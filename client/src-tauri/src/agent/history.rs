use super::Activity;
use crate::error::{Result, TransportError};
use rusqlite::{Connection, params};
use serde::Serialize;
use std::{
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Thread {
    id: String,
    title: String,
    updated_at: i64,
}

#[derive(Serialize)]
pub(crate) struct Message {
    pub id: i64,
    pub role: String,
    pub text: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub activities: Vec<Activity>,
}

pub(super) struct Cursor {
    previous_id: Option<i64>,
    user_id: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Turn {
    previous_id: Option<i64>,
    user_id: i64,
    thread: Thread,
    reply: Message,
}

fn open(scope: &Path) -> rusqlite::Result<Connection> {
    let db = Connection::open(scope.join("agent.sqlite3"))?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch("PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS threads (id TEXT PRIMARY KEY, title TEXT NOT NULL, updated_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id, id);
        CREATE TABLE IF NOT EXISTS message_activity (message_id INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE, data TEXT NOT NULL);")?;
    Ok(db)
}

pub(super) async fn access<T: Send + 'static>(
    scope: PathBuf,
    op: impl FnOnce(&mut Connection) -> rusqlite::Result<T> + Send + 'static,
) -> Result<T> {
    let error = || TransportError::storage("无法读取或写入本机 AI 聊天记录");
    tokio::task::spawn_blocking(move || {
        std::fs::create_dir_all(&scope).map_err(|_| error())?;
        op(&mut open(&scope).map_err(|_| error())?).map_err(|_| error())
    })
    .await
    .map_err(|_| error())?
}

pub(super) fn threads(db: &Connection) -> rusqlite::Result<Vec<Thread>> {
    db.prepare("SELECT id, title, updated_at FROM threads ORDER BY updated_at DESC, rowid DESC")?
        .query_map([], read_thread)?
        .collect()
}

fn read_thread(row: &rusqlite::Row<'_>) -> rusqlite::Result<Thread> {
    Ok(Thread {
        id: row.get(0)?,
        title: row.get(1)?,
        updated_at: row.get(2)?,
    })
}

pub(super) fn messages(db: &Connection, id: &str, limit: i64) -> rusqlite::Result<Vec<Message>> {
    db.prepare("SELECT m.role, m.text, a.data, m.id FROM (SELECT id, role, text FROM messages WHERE thread_id=?1 ORDER BY id DESC LIMIT ?2) m LEFT JOIN message_activity a ON a.message_id=m.id ORDER BY m.id")?
        .query_map(params![id, limit], |row| {
            let data: Option<String> = row.get(2)?;
            Ok(Message { id: row.get(3)?, role: row.get(0)?, text: row.get(1)?, activities: data.and_then(|data| serde_json::from_str(&data).ok()).unwrap_or_default() })
        })?
        .collect()
}

pub(super) fn begin(
    db: &mut Connection,
    id: &str,
    text: &str,
) -> rusqlite::Result<(Vec<rig::message::Message>, Cursor)> {
    let tx = db.transaction()?;
    tx.execute("INSERT INTO threads VALUES (?1, ?2, unixepoch()) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at",
        params![id, text.chars().take(42).collect::<String>()])?;
    // Only the transcript is model input. Report artifacts stay in local history.
    let mut prior = Vec::new();
    let mut previous_id = None;
    {
        let mut query = tx.prepare(
            "SELECT id, role, text FROM messages WHERE thread_id=?1 ORDER BY id DESC LIMIT 24",
        )?;
        let mut rows = query.query([id])?;
        while let Some(row) = rows.next()? {
            if previous_id.is_none() {
                previous_id = Some(row.get(0)?);
            }
            let content: String = row.get(2)?;
            if content.trim().is_empty() {
                continue;
            }
            prior.push(if row.get_ref(1)?.as_str()? == "user" {
                rig::message::Message::user(content)
            } else {
                rig::message::Message::assistant(content)
            });
        }
    }
    prior.reverse();
    tx.execute(
        "INSERT INTO messages(thread_id, role, text) VALUES (?1,'user',?2)",
        params![id, text],
    )?;
    let cursor = Cursor {
        previous_id,
        user_id: tx.last_insert_rowid(),
    };
    tx.commit()?;
    Ok((prior, cursor))
}

pub(super) fn reply(
    db: &mut Connection,
    id: &str,
    text: String,
    activities: Vec<Activity>,
    cursor: Cursor,
) -> rusqlite::Result<Turn> {
    let tx = db.transaction()?;
    tx.execute(
        "INSERT INTO messages(thread_id, role, text) VALUES (?1,'assistant',?2)",
        params![id, text],
    )?;
    let reply_id = tx.last_insert_rowid();
    if !activities.is_empty() {
        let data = serde_json::to_string(&activities)
            .map_err(|error| rusqlite::Error::ToSqlConversionFailure(Box::new(error)))?;
        tx.execute(
            "INSERT INTO message_activity VALUES (?1,?2)",
            params![reply_id, data],
        )?;
    }
    let thread = tx.query_row(
        "UPDATE threads SET updated_at=unixepoch() WHERE id=?1 RETURNING id, title, updated_at",
        [id],
        read_thread,
    )?;
    tx.commit()?;
    Ok(Turn {
        previous_id: cursor.previous_id,
        user_id: cursor.user_id,
        thread,
        reply: Message {
            id: reply_id,
            role: "assistant".into(),
            text,
            activities,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_recent_history_without_changing_thread_title() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE threads (id TEXT PRIMARY KEY, title TEXT, updated_at INT);
             CREATE TABLE messages (id INTEGER PRIMARY KEY, thread_id TEXT, role TEXT, text TEXT);
             CREATE TABLE message_activity (message_id INTEGER PRIMARY KEY, data TEXT);",
        )
        .unwrap();
        let (prior, cursor) = begin(&mut db, "thread", "第一条消息").unwrap();
        assert!(prior.is_empty());
        let first = reply(&mut db, "thread", "第一条回复".into(), vec![], cursor).unwrap();
        assert_eq!(first.previous_id, None);
        assert_eq!(first.thread.title, "第一条消息");
        let (prior, cursor) = begin(&mut db, "thread", "下一条消息").unwrap();
        assert_eq!(prior.len(), 2);
        assert_eq!(cursor.previous_id, Some(first.reply.id));
        assert_eq!(threads(&db).unwrap()[0].title, "第一条消息");
        assert_eq!(messages(&db, "thread", 2).unwrap()[0].role, "assistant");
        // Prompt construction must not even read activity payloads.
        db.execute("DROP TABLE message_activity", []).unwrap();
        for i in 0..30 {
            let (_, cursor) = begin(&mut db, "thread", &format!("用户{i}")).unwrap();
            reply(&mut db, "thread", format!("回复{i}"), vec![], cursor).unwrap();
        }
        let (prior, _) = begin(&mut db, "thread", "继续").unwrap();
        assert_eq!(prior.len(), 24);
        assert_eq!(prior[0], rig::message::Message::user("用户18"));
        assert_eq!(prior[23], rig::message::Message::assistant("回复29"));
    }
}
