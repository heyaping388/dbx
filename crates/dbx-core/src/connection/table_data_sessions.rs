//! Connections that table tabs take turns on.
//!
//! A table tab only reads, with statements DBX generates, and leaves nothing
//! behind in the session. It needs a connection while a statement runs, not for
//! as long as it is open. When every tab had its own, opening a table waited
//! for a new connection first, which takes about a dozen round trips.
//!
//! A request for [`TABLE_DATA_SESSION`] borrows one of a few ordinary
//! single-connection sessions instead: an idle one at once, otherwise the first
//! that is returned or finishes opening. They stay apart from the metadata
//! pool, so a slow table does not hold up the sidebar, and like every other
//! session they are not reset between statements.

use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::pin::Pin;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex, MutexGuard};

use tokio::sync::Notify;
use tokio_util::sync::CancellationToken;

use super::{
    is_mysql_tab_session, limited_mysql, pool_activity_now_ms, AppState, PoolKind, PoolRoutingControl,
    MYSQL_KEEPALIVE_CLEANUP_TIMEOUT,
};
use crate::db;
use crate::models::connection::{ConnectionConfig, DatabaseType};

/// Client session id of the statements that read table data for a tab.
pub const TABLE_DATA_SESSION: &str = "table-data";

/// Client session id of the row counts that run in the background. They can
/// take long, so they leave a connection free for what the user does next.
pub const TABLE_COUNT_SESSION: &str = "table-count";

/// What the pool keys of these sessions have between connection id and number.
const POOL_KEY_INFIX: &str = ":session:table-data-";

/// Several tables opened in a row each get a connection ready, up to this many
/// at a time. More would keep the server busier than waiting for one of them.
const MAX_PREPARED_AT_ONCE: usize = 3;

/// How long a connection stays idle before it is surplus, unless the user set
/// an idle timeout. The same default as for the connections inside a pool.
const DEFAULT_IDLE_SECS: u64 = 300;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum TableDataPurpose {
    Statement,
    BackgroundCount,
    /// Being opened or checked. It is free right after that, so a statement
    /// waits for it instead of opening another.
    Preparation,
}

#[derive(Default)]
struct State {
    /// Pool keys of the sessions somebody holds. An open one that is not listed
    /// is idle.
    taken: HashMap<String, TableDataPurpose>,
    last_number: u64,
    /// Lets a caller notice a return that happened after it looked for an idle
    /// session.
    returns: u64,
}

#[derive(Default)]
pub(super) struct TableDataSessions {
    state: Mutex<State>,
    returned: Notify,
}

impl TableDataSessions {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|error| error.into_inner())
    }

    fn release(&self, pool_key: &str) {
        {
            let mut state = self.state();
            state.taken.remove(pool_key);
            state.returns += 1;
        }
        self.returned.notify_waiters();
    }
}

/// Exclusive use of one session until it is given back.
///
/// Dropping it closes the connection instead: whoever held it did not get to
/// the point of knowing that the next tab can use it.
pub(crate) struct TableDataSession {
    client_session_id: String,
    pool_key: String,
    sessions: Arc<TableDataSessions>,
    routing: PoolRoutingControl,
    reusable: bool,
}

impl TableDataSession {
    pub(crate) fn client_session_id(&self) -> &str {
        &self.client_session_id
    }

    pub(crate) fn give_back(mut self) {
        self.reusable = true;
    }
}

impl Drop for TableDataSession {
    fn drop(&mut self) {
        if self.reusable {
            self.sessions.release(&self.pool_key);
            return;
        }
        // It stays taken until its pool is gone, so that nobody picks it up.
        let pool_key = self.pool_key.clone();
        let sessions = self.sessions.clone();
        let routing = self.routing.clone();
        let supervisor = routing.task_supervisor.clone();
        supervisor.spawn_once(format!("table-data-session:{pool_key}"), move |_| async move {
            routing.detach_pool_by_key(&pool_key, false).await;
            sessions.release(&pool_key);
        });
    }
}

fn pool_key_prefix(config: &ConnectionConfig) -> String {
    format!("{}{POOL_KEY_INFIX}", config.id)
}

impl AppState {
    /// A session for one statement of a table tab, or `None` when tabs of this
    /// connection cannot share. Fails only when the wait is cancelled.
    ///
    /// Type-erased like the other steps in front of a statement, see
    /// `get_or_create_statement_pool`.
    pub(crate) fn borrow_table_data_session<'a>(
        &'a self,
        connection_id: &'a str,
        database: &'a str,
        purpose: TableDataPurpose,
        cancel_token: Option<&'a CancellationToken>,
    ) -> Pin<Box<dyn Future<Output = Result<Option<TableDataSession>, String>> + Send + 'a>> {
        Box::pin(async move {
            match self.table_data_config(connection_id).await {
                Some(config) => self.claim_table_data_session(&config, database, purpose, cancel_token).await,
                None => Ok(None),
            }
        })
    }

    /// Gets a session ready for the next table, so that nobody waits for it.
    ///
    /// Opens one when all are taken. Otherwise it does what the next statement
    /// would have to do first on the idle one: check that the connection still
    /// works after a pause, and select the database.
    pub(super) async fn prewarm_table_data_session(
        &self,
        config: &ConnectionConfig,
        database: &str,
    ) -> Result<(), String> {
        let Some(session) =
            self.claim_table_data_session(config, database, TableDataPurpose::Preparation, None).await?
        else {
            return Ok(());
        };
        self.prepare_table_data_session(config, database, &session).await?;
        session.give_back();
        Ok(())
    }

    /// Closes what a burst of tables left behind, except the session of each
    /// connection that was used last.
    pub(super) async fn close_surplus_table_data_sessions(&self) {
        let open: HashSet<String> =
            self.connections.read().await.keys().filter(|key| key.contains(POOL_KEY_INFIX)).cloned().collect();
        self.mysql_client_sessions.write().await.retain(|key, _| !key.contains(POOL_KEY_INFIX) || open.contains(key));

        let mut by_connection: HashMap<String, Vec<(u64, String)>> = HashMap::new();
        for pool_key in open {
            let Some((connection_id, _)) = pool_key.rsplit_once(POOL_KEY_INFIX) else { continue };
            let connection_id = connection_id.to_string();
            let used_at = self.table_data_session_used_at(&pool_key).await;
            by_connection.entry(connection_id).or_default().push((used_at, pool_key));
        }
        let now = pool_activity_now_ms();
        for (connection_id, mut sessions) in by_connection {
            let idle_secs = self.configs.read().await.get(&connection_id).map(|config| config.idle_timeout_secs);
            let idle_ms = idle_secs.filter(|secs| *secs >= 30).unwrap_or(DEFAULT_IDLE_SECS) * 1000;
            sessions.sort_unstable();
            sessions.pop();
            for (used_at, pool_key) in sessions {
                if now.saturating_sub(used_at) <= idle_ms {
                    continue;
                }
                // Dropped right away, which closes the connection.
                drop(self.take_table_data_session(pool_key, TableDataPurpose::Statement));
            }
        }
    }

    /// Config of `connection_id` when its table tabs can share connections.
    ///
    /// Doris and StarRocks keep a session per database and catalog, and with a
    /// connection limit all tabs already share one pool.
    pub(super) async fn table_data_config(&self, connection_id: &str) -> Option<ConnectionConfig> {
        let config = self.configs.read().await.get(connection_id).cloned()?;
        let can_share = config.db_type == DatabaseType::Mysql
            && db::mysql::mysql_catalog_dialect(config.db_type, config.driver_profile.as_deref()).is_none()
            && !limited_mysql(&config);
        can_share.then_some(config)
    }

    async fn claim_table_data_session(
        &self,
        config: &ConnectionConfig,
        database: &str,
        purpose: TableDataPurpose,
        cancel_token: Option<&CancellationToken>,
    ) -> Result<Option<TableDataSession>, String> {
        let prefix = pool_key_prefix(config);
        loop {
            let returned = self.table_data_sessions.returned.notified();
            let returns = self.table_data_sessions.state().returns;
            if let Some(session) = self.claim_idle_table_data_session(config, database, purpose).await {
                return Ok(Some(session));
            }
            let new_pool_key = {
                let mut state = self.table_data_sessions.state();
                if state.returns != returns {
                    continue;
                }
                let in_preparation = state
                    .taken
                    .iter()
                    .filter(|(key, purpose)| **purpose == TableDataPurpose::Preparation && key.starts_with(&prefix))
                    .count();
                match purpose {
                    TableDataPurpose::Statement | TableDataPurpose::BackgroundCount if in_preparation > 0 => None,
                    TableDataPurpose::Preparation if in_preparation >= MAX_PREPARED_AT_ONCE => return Ok(None),
                    _ => {
                        state.last_number += 1;
                        let pool_key = format!("{prefix}{}", state.last_number);
                        state.taken.insert(pool_key.clone(), purpose);
                        Some(pool_key)
                    }
                }
            };
            if let Some(pool_key) = new_pool_key {
                return Ok(Some(self.table_data_session(pool_key)));
            }
            match cancel_token {
                Some(token) => tokio::select! {
                    _ = returned => {}
                    _ = token.cancelled() => return Err(crate::query::canceled_error()),
                },
                None => returned.await,
            }
        }
    }

    /// Takes the idle session on which a statement for `database` runs soonest:
    /// the server answered on it lately, then it already has that database
    /// selected, then it was used last. A background count takes the last one
    /// in that order, and only if another stays idle.
    async fn claim_idle_table_data_session(
        &self,
        config: &ConnectionConfig,
        database: &str,
        purpose: TableDataPurpose,
    ) -> Option<TableDataSession> {
        let prefix = pool_key_prefix(config);
        let open: Vec<(String, bool)> = self
            .connections
            .read()
            .await
            .iter()
            .filter(|(key, _)| key.starts_with(&prefix) && is_mysql_tab_session(config, key))
            .filter_map(|(key, pool)| match pool {
                PoolKind::Mysql(pool, _) => Some((key.clone(), pool.answered_recently())),
                _ => None,
            })
            .collect();
        let mut ranked = Vec::with_capacity(open.len());
        for (pool_key, answered_recently) in open {
            // Another login of the web version opened it with its own password.
            if self.pool_credential_owner_mismatch(config, &pool_key).await {
                continue;
            }
            let has_database = self.has_mysql_session_database(&pool_key, database).await;
            let used_at = self.table_data_session_used_at(&pool_key).await;
            ranked.push((answered_recently, has_database, used_at, pool_key));
        }
        ranked.sort_unstable();

        let mut state = self.table_data_sessions.state();
        let mut idle = ranked.into_iter().map(|(.., pool_key)| pool_key).filter(|key| !state.taken.contains_key(key));
        let pool_key = match purpose {
            TableDataPurpose::BackgroundCount => idle.next().filter(|_| idle.next().is_some()),
            TableDataPurpose::Statement | TableDataPurpose::Preparation => idle.next_back(),
        }?;
        state.taken.insert(pool_key.clone(), purpose);
        drop(state);
        Some(self.table_data_session(pool_key))
    }

    fn take_table_data_session(&self, pool_key: String, purpose: TableDataPurpose) -> Option<TableDataSession> {
        {
            let mut state = self.table_data_sessions.state();
            if state.taken.contains_key(&pool_key) {
                return None;
            }
            state.taken.insert(pool_key.clone(), purpose);
        }
        Some(self.table_data_session(pool_key))
    }

    fn table_data_session(&self, pool_key: String) -> TableDataSession {
        let number = pool_key.rsplit_once(POOL_KEY_INFIX).map_or("", |(_, number)| number);
        TableDataSession {
            client_session_id: format!("{TABLE_DATA_SESSION}-{number}"),
            pool_key,
            sessions: self.table_data_sessions.clone(),
            routing: self.pool_routing_control(),
            reusable: false,
        }
    }

    async fn prepare_table_data_session(
        &self,
        config: &ConnectionConfig,
        database: &str,
        session: &TableDataSession,
    ) -> Result<(), String> {
        let pool_key = &session.pool_key;
        let Some(PoolKind::Mysql(pool, _)) = self.pool_handle(pool_key).await else {
            let database = Some(database).filter(|database| !database.is_empty());
            self.get_or_create_pool_for_session(&config.id, database, Some(session.client_session_id())).await?;
            self.touch_pool_activity(pool_key).await;
            return Ok(());
        };
        if pool.answered_recently()
            && (database.is_empty() || self.has_mysql_session_database(pool_key, database).await)
        {
            return Ok(());
        }
        // Selecting a database may run twice, so it needs no `PING` of its own.
        let checkout_timeout = pool.checkout_timeout();
        let mut conn = db::mysql::get_conn_for_replayable_statement(
            &pool,
            checkout_timeout,
            MYSQL_KEEPALIVE_CLEANUP_TIMEOUT,
            None,
        )
        .await?;
        let selected = crate::query::apply_mysql_client_session_context(self, pool_key, &pool, &mut conn, database);
        match tokio::time::timeout(checkout_timeout, selected).await {
            Ok(Ok(())) => pool.record_reply(&conn),
            // The statement that needs the database reports what is wrong with it.
            Ok(Err(error)) if db::mysql::is_statement_rejection(&error) => {}
            Ok(Err(error)) => return Err(error),
            Err(_) => return Err("MySQL did not answer in time".to_string()),
        }
        self.touch_pool_activity(pool_key).await;
        Ok(())
    }

    async fn has_mysql_session_database(&self, pool_key: &str, database: &str) -> bool {
        self.mysql_client_sessions.read().await.get(pool_key).is_some_and(|session| session.database == database)
    }

    async fn table_data_session_used_at(&self, pool_key: &str) -> u64 {
        self.pool_activity
            .read()
            .await
            .get(pool_key)
            .map_or(0, |activity| activity.last_used_at_ms.load(Ordering::Relaxed))
    }

    /// Makes the next statement select its database again.
    ///
    /// Called after a statement failed. Something behind the server's back, such
    /// as a proxy that replaced its own connection, may have lost the database.
    /// A tab that kept failing could be closed and opened again, but a shared
    /// session outlives it.
    pub(crate) async fn forget_table_data_database(&self, session: &TableDataSession) {
        if let Some(tracked) = self.mysql_client_sessions.write().await.get_mut(&session.pool_key) {
            tracked.database.clear();
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use super::super::tests::{mysql_config, test_app_state};
    use super::super::{MysqlMode, PoolActivity};
    use super::*;

    async fn add_session(state: &AppState, pool_key: &str, idle: Duration) {
        let pool = db::mysql::MySqlPool::new("mysql://root@127.0.0.1:3306/loans", 1);
        state.connections.write().await.insert(pool_key.into(), PoolKind::Mysql(pool, MysqlMode::Normal));
        state.pool_activity.write().await.insert(pool_key.into(), PoolActivity::idle_for(idle));
    }

    async fn open_sessions(state: &AppState) -> Vec<String> {
        let mut keys: Vec<_> = state.connections.read().await.keys().cloned().collect();
        keys.sort_unstable();
        keys
    }

    #[tokio::test]
    async fn only_the_session_used_last_outlives_the_idle_timeout() {
        let (state, dir) = test_app_state().await;
        for id in ["conn", "other"] {
            let mut config = mysql_config(None);
            config.id = id.into();
            config.idle_timeout_secs = 60;
            state.configs.write().await.insert(id.into(), config);
        }
        let minutes = |minutes: u64| Duration::from_secs(minutes * 60);
        // The tab next to them closes its connection itself.
        for (pool_key, idle) in [
            ("conn:session:table-data-1", minutes(9)),
            ("conn:session:table-data-2", minutes(3)),
            ("conn:session:table-data-3", minutes(2)),
            ("conn:session:table-data-4", minutes(0)),
            ("conn:session:tab-1", minutes(30)),
            ("other:session:table-data-5", minutes(30)),
        ] {
            add_session(&state, pool_key, idle).await;
        }
        // A read that takes longer than the idle timeout is still running.
        let running =
            state.take_table_data_session("conn:session:table-data-2".into(), TableDataPurpose::Statement).unwrap();

        state.sweep_idle_connections().await;
        for _ in 0..200 {
            if open_sessions(&state).await.len() == 4 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        assert_eq!(
            open_sessions(&state).await,
            [
                "conn:session:tab-1",
                "conn:session:table-data-2",
                "conn:session:table-data-4",
                "other:session:table-data-5"
            ]
        );
        running.give_back();
        assert!(state.table_data_sessions.state().taken.is_empty());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn the_session_that_needs_the_fewest_round_trips_comes_first() {
        let (state, dir) = test_app_state().await;
        let config = mysql_config(None);
        for (number, idle) in [(1, 10), (2, 20), (3, 30)] {
            add_session(&state, &format!("conn:session:table-data-{number}"), Duration::from_secs(idle)).await;
        }
        let key = "conn:session:table-data-3";
        let Some(PoolKind::Mysql(pool, _)) = state.pool_handle(key).await else { panic!("no pool") };
        state.mysql_client_session_database_change(key, &pool, 7, "archive").await.unwrap();
        state.record_mysql_client_session_database(key, &pool, "archive").await;

        let mut borrowed = Vec::new();
        for (database, expected) in [("archive", "table-data-3"), ("loans", "table-data-1"), ("loans", "table-data-2")]
        {
            let session =
                state.claim_idle_table_data_session(&config, database, TableDataPurpose::Statement).await.unwrap();
            assert_eq!(session.client_session_id(), expected);
            borrowed.push(session);
        }
        assert!(state.claim_idle_table_data_session(&config, "loans", TableDataPurpose::Statement).await.is_none());
        borrowed.into_iter().for_each(TableDataSession::give_back);
        let _ = std::fs::remove_dir_all(dir);
    }
}
