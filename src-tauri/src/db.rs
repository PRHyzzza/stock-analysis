//! 本地历史库（SQLite / rusqlite）
//!
//! 落库内容：行情快照 / 日K（按周期）/ 资金流向 / 提醒事件
//!
//! 设计约束（见 PROJECT.md 约定 18）：
//!   - 库未初始化或 SQL 失败时只打印 stderr，**绝不影响**原命令返回（落库是尽力而为的旁路）
//!   - 行情快照按 code 节流（>= 60s 才写），避免 30s 级批量刷新产生海量行
//!   - 事件类表以本地日期去重/归档，日期统一用 SQLite 内建 `date('now','+8 hours')`（UTC+8）计算，
//!     不引入 chrono，也不依赖前端传入日期
//!   - 启动时按保留天数清理（行情快照 30 天、事件类 180 天），避免库无限增长

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use rusqlite::{params, Connection};

use crate::types::{
    AlertEventInput, DbStats, KlineCodeInfo, KlineItem, MoneyFlow, MoneyFlowHistoryItem, StockQuote,
};

const DB_FILENAME: &str = "stock-analysis.db";
/// v2：为各表的 ts 列补索引（prune 的 `DELETE ... WHERE ts < ?` 走全表扫描）
/// v3：删除 signal_event（「历史信号胜率」面板移除后该表已无读取方）
/// v4：删除 watchlist_change（只写无读，已无任何展示方）
const SCHEMA_VERSION: i64 = 4;
/// 同一只股票的行情快照最小写入间隔（秒）
const QUOTE_MIN_INTERVAL_SECS: i64 = 60;
/// 行情快照保留天数
const QUOTE_RETENTION_DAYS: i64 = 30;
/// 事件类表（提醒）保留天数
const EVENT_RETENTION_DAYS: i64 = 180;

static DB: OnceLock<Mutex<Connection>> = OnceLock::new();
static DB_PATH: OnceLock<PathBuf> = OnceLock::new();
static QUOTE_LAST_TS: OnceLock<Mutex<HashMap<String, i64>>> = OnceLock::new();

/// 当前 Unix 秒
fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn lock_db() -> Option<MutexGuard<'static, Connection>> {
    match DB.get() {
        Some(mutex) => match mutex.lock() {
            Ok(guard) => Some(guard),
            Err(e) => {
                eprintln!("[db] 连接锁中毒: {e}");
                None
            }
        },
        None => None,
    }
}

/// 静默落库：库未初始化或 SQL 失败时只记录日志，不向外抛错
fn silent<F, T>(what: &str, f: F) -> Option<T>
where
    F: FnOnce(&Connection) -> rusqlite::Result<T>,
{
    let conn = lock_db()?;
    match f(&conn) {
        Ok(v) => Some(v),
        Err(e) => {
            eprintln!("[db] 落库失败（{what}）: {e}");
            None
        }
    }
}

/// 需要向调用方报告错误的落库/查询入口（新命令用）
/// 区分「库未初始化」与「连接锁中毒」两种情况，便于前端提示具体原因
/// （旧实现两者都报「未初始化」，锁中毒时用户完全看不出真实故障）
fn fallible<F, T>(what: &str, f: F) -> Result<T, String>
where
    F: FnOnce(&Connection) -> rusqlite::Result<T>,
{
    let mutex = DB.get().ok_or_else(|| "本地历史库未初始化".to_string())?;
    let conn = mutex
        .lock()
        .map_err(|e| format!("本地历史库连接锁中毒: {e}"))?;
    f(&conn).map_err(|e| format!("{what}: {e}"))
}

// ---------------------------------------------------------------- 初始化

/// 打开（必要时创建）本地库并完成迁移与清理。
/// 在 Tauri `.setup()` 中调用；失败不阻断应用启动。
pub fn init(app_data_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(app_data_dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    let path = app_data_dir.join(DB_FILENAME);
    let conn = Connection::open(&path).map_err(|e| format!("打开本地库失败: {e}"))?;

    conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;")
        .map_err(|e| format!("初始化 WAL 失败: {e}"))?;
    migrate(&conn).map_err(|e| format!("迁移 schema 失败: {e}"))?;
    if let Err(e) = prune(&conn) {
        eprintln!("[db] 历史清理失败: {e}");
    }

    let _ = DB_PATH.set(path.clone());
    DB.set(Mutex::new(conn))
        .map_err(|_| "本地库重复初始化".to_string())?;
    Ok(path)
}

fn migrate(conn: &Connection) -> rusqlite::Result<()> {
    let version: i64 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= SCHEMA_VERSION {
        return Ok(());
    }

    conn.execute_batch(
        r#"
        CREATE TABLE IF NOT EXISTS quote_snapshot (
            ts INTEGER NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
            price REAL NOT NULL DEFAULT 0, prev_close REAL NOT NULL DEFAULT 0,
            open REAL NOT NULL DEFAULT 0, high REAL NOT NULL DEFAULT 0, low REAL NOT NULL DEFAULT 0,
            change_pct REAL NOT NULL DEFAULT 0, volume REAL NOT NULL DEFAULT 0,
            turnover REAL NOT NULL DEFAULT 0, turnover_rate REAL NOT NULL DEFAULT 0,
            pe REAL NOT NULL DEFAULT 0, amplitude REAL NOT NULL DEFAULT 0,
            PRIMARY KEY (code, ts)
        );

        CREATE TABLE IF NOT EXISTS kline (
            code TEXT NOT NULL, period TEXT NOT NULL, date TEXT NOT NULL,
            open REAL NOT NULL DEFAULT 0, high REAL NOT NULL DEFAULT 0,
            low REAL NOT NULL DEFAULT 0, close REAL NOT NULL DEFAULT 0,
            volume REAL NOT NULL DEFAULT 0, turnover REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (code, period, date)
        );

        CREATE TABLE IF NOT EXISTS money_flow (
            code TEXT NOT NULL, date TEXT NOT NULL, ts INTEGER NOT NULL DEFAULT 0,
            main_net REAL NOT NULL DEFAULT 0, main_pct REAL NOT NULL DEFAULT 0,
            super_large_net REAL NOT NULL DEFAULT 0, large_net REAL NOT NULL DEFAULT 0,
            medium_net REAL NOT NULL DEFAULT 0, small_net REAL NOT NULL DEFAULT 0,
            PRIMARY KEY (code, date)
        );

        CREATE TABLE IF NOT EXISTS alert_event (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts INTEGER NOT NULL, date TEXT NOT NULL, code TEXT NOT NULL,
            kind TEXT NOT NULL DEFAULT '', message TEXT NOT NULL DEFAULT '',
            price REAL NOT NULL DEFAULT 0, target REAL NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_alert_event_code ON alert_event(code, date);

        -- v2：清理任务按 ts 范围删除，主键 (code, ts) 与 (code, date) 索引都用不上 ts，
        -- 旧库升级到 v2 时在这里补建（CREATE INDEX IF NOT EXISTS 保证可重复执行）
        CREATE INDEX IF NOT EXISTS idx_quote_snapshot_ts ON quote_snapshot(ts);
        CREATE INDEX IF NOT EXISTS idx_alert_event_ts ON alert_event(ts);

        -- v3：signal_event 已废弃（历史信号胜率面板移除后无读取方），升级时连同其索引一并删除
        DROP TABLE IF EXISTS signal_event;
        -- v4：watchlist_change 只写无读（无任何展示方），升级时删除旧表
        DROP TABLE IF EXISTS watchlist_change;
        "#,
    )?;

    conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    Ok(())
}

fn prune(conn: &Connection) -> rusqlite::Result<()> {
    let quote_cutoff = now_secs() - QUOTE_RETENTION_DAYS * 86400;
    let event_cutoff = now_secs() - EVENT_RETENTION_DAYS * 86400;
    conn.execute("DELETE FROM quote_snapshot WHERE ts < ?1", params![quote_cutoff])?;
    conn.execute("DELETE FROM alert_event WHERE ts < ?1", params![event_cutoff])?;
    Ok(())
}

// ---------------------------------------------------------------- 写入

/// 落行情快照（按 code 60s 节流）。批量接口每轮调用一次。
pub fn record_quotes(quotes: &[StockQuote]) {
    if quotes.is_empty() || DB.get().is_none() {
        return;
    }
    let now = now_secs();
    let pending: Vec<&StockQuote> = {
        let mut last = match QUOTE_LAST_TS
            .get_or_init(|| Mutex::new(HashMap::new()))
            .lock()
        {
            Ok(guard) => guard,
            Err(_) => return,
        };
        quotes
            .iter()
            .filter(|q| {
                if q.code.is_empty() {
                    return false;
                }
                let prev = last.get(&q.code).copied().unwrap_or(0);
                if now - prev < QUOTE_MIN_INTERVAL_SECS {
                    return false;
                }
                last.insert(q.code.clone(), now);
                true
            })
            .collect()
    };
    if pending.is_empty() {
        return;
    }

    let written = pending.len();
    let ok = silent("行情快照", |conn| {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT OR REPLACE INTO quote_snapshot
                 (ts, code, name, price, prev_close, open, high, low, change_pct, volume, turnover, turnover_rate, pe, amplitude)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)",
            )?;
            for q in &pending {
                stmt.execute(params![
                    now,
                    q.code,
                    q.name,
                    q.price,
                    q.prev_close,
                    q.open,
                    q.high,
                    q.low,
                    q.change_pct,
                    q.volume,
                    q.turnover,
                    q.turnover_rate,
                    q.pe,
                    q.amplitude,
                ])?;
            }
        }
        tx.commit()
    });

    // 写入失败时回退节流时间戳，下一轮可重试
    if ok.is_none() {
        if let Some(mutex) = QUOTE_LAST_TS.get() {
            if let Ok(mut last) = mutex.lock() {
                for q in &pending {
                    last.insert(q.code.clone(), 0);
                }
            }
        }
        eprintln!("[db] 本轮 {written} 条行情快照未落库");
    }
}

/// 落 K 线（整体 upsert，覆盖最新一根的变化）
pub fn record_kline(code: &str, period: &str, items: &[KlineItem]) {
    if code.is_empty() || items.is_empty() {
        return;
    }
    let now = now_secs();
    silent("K 线", |conn| {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT OR REPLACE INTO kline
                 (code, period, date, open, high, low, close, volume, turnover, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )?;
            for item in items {
                if item.date.is_empty() {
                    continue;
                }
                stmt.execute(params![
                    code,
                    period,
                    item.date,
                    item.open,
                    item.high,
                    item.low,
                    item.close,
                    item.volume,
                    item.turnover,
                    now,
                ])?;
            }
        }
        tx.commit()
    });
}

/// 批量导入全市场日 K（dump 用）：整批一个事务，调用方控制批大小以缩短锁持有时间
pub fn import_kline_batch(period: &str, rows: &[(String, KlineItem)]) -> Result<usize, String> {
    if rows.is_empty() {
        return Ok(0);
    }
    let now = now_secs();
    let mutex = DB.get().ok_or_else(|| "本地历史库未初始化".to_string())?;
    let conn = mutex
        .lock()
        .map_err(|e| format!("本地历史库连接锁中毒: {e}"))?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|e| format!("批量导入事务失败: {e}"))?;
    {
        let mut stmt = tx
            .prepare_cached(
                "INSERT OR REPLACE INTO kline
                 (code, period, date, open, high, low, close, volume, turnover, updated_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
            )
            .map_err(|e| format!("批量导入语句失败: {e}"))?;
        for (code, item) in rows {
            if item.date.is_empty() {
                continue;
            }
            stmt.execute(params![
                code,
                period,
                item.date,
                item.open,
                item.high,
                item.low,
                item.close,
                item.volume,
                item.turnover,
                now,
            ])
            .map_err(|e| format!("批量导入 K 线失败: {e}"))?;
        }
    }
    tx.commit().map_err(|e| format!("批量导入提交失败: {e}"))?;
    Ok(rows.len())
}

/// 落当日资金流向（同一交易日覆盖写入）
pub fn record_money_flow(code: &str, flow: &MoneyFlow) {
    if code.is_empty() {
        return;
    }
    let now = now_secs();
    silent("资金流向", |conn| {
        conn.execute(
            "INSERT INTO money_flow
             (code, date, ts, main_net, main_pct, super_large_net, large_net, medium_net, small_net)
             VALUES (?1, date('now', '+8 hours'), ?2, ?3, ?4, ?5, ?6, ?7, ?8)
             ON CONFLICT(code, date) DO UPDATE SET
                ts = excluded.ts, main_net = excluded.main_net, main_pct = excluded.main_pct,
                super_large_net = excluded.super_large_net, large_net = excluded.large_net,
                medium_net = excluded.medium_net, small_net = excluded.small_net",
            params![
                code,
                now,
                flow.main_net_inflow,
                flow.main_net_pct,
                flow.super_large_net,
                flow.large_net,
                flow.medium_net,
                flow.small_net,
            ],
        )?;
        Ok(())
    });
}

/// 资金流向历史 upsert：历史接口没有「主力占比」，写入值固定 0；
/// 因此冲突时**不更新 main_pct**，保留实时接口（record_money_flow）写入的真实占比。
/// 旧实现用 INSERT OR REPLACE，整行被替换后 main_pct 被冲成 0。
const SQL_MONEY_FLOW_HISTORY_UPSERT: &str =
    "INSERT INTO money_flow
     (code, date, ts, main_net, main_pct, super_large_net, large_net, medium_net, small_net)
     VALUES (?1, ?2, ?3, ?4, 0, ?5, ?6, ?7, ?8)
     ON CONFLICT(code, date) DO UPDATE SET
        ts = excluded.ts, main_net = excluded.main_net,
        super_large_net = excluded.super_large_net, large_net = excluded.large_net,
        medium_net = excluded.medium_net, small_net = excluded.small_net";

/// 落资金流向历史（按 item.date 写入）
pub fn record_money_flow_history(code: &str, items: &[MoneyFlowHistoryItem]) {
    if code.is_empty() || items.is_empty() {
        return;
    }
    let now = now_secs();
    silent("资金流向历史", |conn| {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare_cached(SQL_MONEY_FLOW_HISTORY_UPSERT)?;
            for item in items {
                if item.date.is_empty() {
                    continue;
                }
                stmt.execute(params![
                    code,
                    item.date,
                    now,
                    item.main_net_inflow,
                    item.super_large_net,
                    item.large_net,
                    item.medium_net,
                    item.small_net,
                ])?;
            }
        }
        tx.commit()
    });
}

/// 落提醒事件（每次通知成功记一条，不去重：同一提醒多次触发本身是有效信息）
pub fn record_alert_events(events: &[AlertEventInput]) -> Result<usize, String> {
    if events.is_empty() {
        return Ok(0);
    }
    let now = now_secs();
    fallible("提醒事件", |conn| {
        let tx = conn.unchecked_transaction()?;
        let mut inserted = 0usize;
        {
            let mut stmt = tx.prepare(
                "INSERT INTO alert_event (ts, date, code, kind, message, price, target)
                 VALUES (?1, date('now', '+8 hours'), ?2, ?3, ?4, ?5, ?6)",
            )?;
            for event in events {
                if event.code.is_empty() {
                    continue;
                }
                inserted += stmt.execute(params![
                    now,
                    event.code,
                    event.kind,
                    event.message,
                    event.price,
                    event.target,
                ])?;
            }
        }
        tx.commit()?;
        Ok(inserted)
    })
}

// ---------------------------------------------------------------- 查询

/// 读取本地 K 线（按日期升序，最多 limit 根，取最近 limit 根）
pub fn query_kline(code: &str, period: &str, limit: u32) -> Result<Vec<KlineItem>, String> {
    let limit = limit.clamp(1, 2000) as i64;
    fallible("读取 K 线", |conn| {
        let mut stmt = conn.prepare(
            "SELECT date, open, close, high, low, volume, turnover FROM kline
             WHERE code = ?1 AND period = ?2 ORDER BY date DESC LIMIT ?3",
        )?;
        let rows = stmt.query_map(params![code, period, limit], |row| {
            Ok(KlineItem {
                date: row.get(0)?,
                open: row.get(1)?,
                close: row.get(2)?,
                high: row.get(3)?,
                low: row.get(4)?,
                volume: row.get(5)?,
                turnover: row.get(6)?,
            })
        })?;
        let mut items: Vec<KlineItem> = rows.collect::<rusqlite::Result<_>>()?;
        items.reverse();
        Ok(items)
    })
}

/// 列出某周期下至少有 `min_bars` 根 K 线的代码（一目选股扫描的候选池）。
///
/// 只读旁路：扫描不依赖远端，候选来自用户浏览过并已自然落库的日 K。
/// 根数不足的代码由调用方按「跳过」披露，不在这里过滤成静默漏掉。
pub fn kline_codes(period: &str, min_bars: i64) -> Result<Vec<KlineCodeInfo>, String> {
    fallible("读取 K 线代码", |conn| {
        kline_codes_on(conn, period, min_bars)
    })
}

fn kline_codes_on(
    conn: &Connection,
    period: &str,
    min_bars: i64,
) -> rusqlite::Result<Vec<KlineCodeInfo>> {
    let min_bars = min_bars.max(1);
    let mut stmt = conn.prepare(
        "SELECT k.code, COUNT(*) AS bars, MIN(k.date), MAX(k.date),
                COALESCE((SELECT q.name FROM quote_snapshot q WHERE q.code = k.code
                          ORDER BY q.ts DESC LIMIT 1), '') AS name
         FROM kline k WHERE k.period = ?1
         GROUP BY k.code HAVING COUNT(*) >= ?2
         ORDER BY k.code",
    )?;
    let rows = stmt.query_map(params![period, min_bars], |row| {
        Ok(KlineCodeInfo {
            code: row.get(0)?,
            bars: row.get(1)?,
            first_date: row.get(2)?,
            last_date: row.get(3)?,
            name: row.get(4)?,
        })
    })?;
    rows.collect()
}

fn scalar_i64(conn: &Connection, sql: &str) -> rusqlite::Result<i64> {
    conn.query_row(sql, [], |row| row.get(0))
}

fn scalar_str(conn: &Connection, sql: &str) -> rusqlite::Result<String> {
    conn.query_row(sql, [], |row| row.get::<_, Option<String>>(0))
        .map(|v| v.unwrap_or_default())
}

/// 本地库概况（行数 / 日期范围 / 文件大小），供回测面板展示
pub fn stats() -> Result<DbStats, String> {
    let mut out = fallible("读取库统计", |conn| {
        Ok(DbStats {
            path: String::new(),
            size_bytes: 0,
            quote_rows: scalar_i64(conn, "SELECT COUNT(*) FROM quote_snapshot")?,
            quote_codes: scalar_i64(conn, "SELECT COUNT(DISTINCT code) FROM quote_snapshot")?,
            quote_first_date: scalar_str(
                conn,
                "SELECT date(MIN(ts), 'unixepoch', '+8 hours') FROM quote_snapshot",
            )?,
            quote_last_date: scalar_str(
                conn,
                "SELECT date(MAX(ts), 'unixepoch', '+8 hours') FROM quote_snapshot",
            )?,
            kline_rows: scalar_i64(conn, "SELECT COUNT(*) FROM kline")?,
            kline_codes: scalar_i64(conn, "SELECT COUNT(DISTINCT code) FROM kline")?,
            kline_first_date: scalar_str(conn, "SELECT MIN(date) FROM kline")?,
            kline_last_date: scalar_str(conn, "SELECT MAX(date) FROM kline")?,
            money_rows: scalar_i64(conn, "SELECT COUNT(*) FROM money_flow")?,
            alert_rows: scalar_i64(conn, "SELECT COUNT(*) FROM alert_event")?,
            alert_rows_today: scalar_i64(
                conn,
                "SELECT COUNT(*) FROM alert_event WHERE date = date('now', '+8 hours')",
            )?,
            alert_rows_distinct: scalar_i64(
                conn,
                "SELECT COUNT(*) FROM (SELECT DISTINCT code, date, kind FROM alert_event)",
            )?,
            alert_first_date: scalar_str(conn, "SELECT MIN(date) FROM alert_event")?,
            alert_last_date: scalar_str(conn, "SELECT MAX(date) FROM alert_event")?,
        })
    })?;

    if let Some(path) = DB_PATH.get() {
        out.path = path.to_string_lossy().to_string();
        out.size_bytes = std::fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 内存库 + 完整迁移（不触碰全局 DB，避免测试互相干扰）
    fn mem_conn() -> Connection {
        let conn = Connection::open_in_memory().expect("打开内存库失败");
        migrate(&conn).expect("迁移失败");
        conn
    }

    #[test]
    fn migrate_sets_schema_version_and_ts_indexes() {
        let conn = mem_conn();
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("读取 user_version 失败");
        assert_eq!(version, SCHEMA_VERSION, "user_version 应等于 SCHEMA_VERSION");

        for index in [
            "idx_quote_snapshot_ts",
            "idx_alert_event_ts",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = ?1",
                    params![index],
                    |row| row.get(0),
                )
                .expect("查询索引失败");
            assert_eq!(count, 1, "缺少 ts 索引 {index}");
        }
    }

    #[test]
    fn migrate_is_idempotent() {
        let conn = mem_conn();
        // 二次迁移应早退，不报错、版本不变
        migrate(&conn).expect("重复迁移不应失败");
        let version: i64 = conn
            .query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("读取 user_version 失败");
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn migrate_creates_all_event_tables() {
        let conn = mem_conn();
        for table in [
            "quote_snapshot",
            "kline",
            "money_flow",
            "alert_event",
        ] {
            let count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .expect("查询表失败");
            assert_eq!(count, 1, "缺少表 {table}");
        }
    }

    #[test]
    fn migrate_drops_signal_event() {
        // v3 起 signal_event 已废弃：全新库不应创建它；旧库升级时 migrate 的
        // `DROP TABLE IF EXISTS signal_event` 也应把它清掉（连带索引）。
        let conn = mem_conn();
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'signal_event'",
                [],
                |row| row.get(0),
            )
            .expect("查询表失败");
        assert_eq!(exists, 0, "signal_event 不应存在");

        // 模拟旧库：手工建回 signal_event，再跑一次迁移应删除它
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS signal_event (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL);",
        )
        .expect("重建旧表失败");
        // 强制绕过「版本已是最新则早退」：把 user_version 退回 v2
        conn.execute_batch("PRAGMA user_version = 2").expect("回退版本失败");
        migrate(&conn).expect("迁移失败");
        let exists_after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'signal_event'",
                [],
                |row| row.get(0),
            )
            .expect("查询表失败");
        assert_eq!(exists_after, 0, "迁移后 signal_event 应被删除");
    }

    #[test]
    fn migrate_drops_watchlist_change() {
        // v4 起 watchlist_change 已废弃（只写无读）：新库不建，旧库升级删表
        let conn = mem_conn();
        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_change'",
                [],
                |row| row.get(0),
            )
            .expect("查询表失败");
        assert_eq!(exists, 0, "watchlist_change 不应存在");

        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS watchlist_change (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL);",
        )
        .expect("重建旧表失败");
        conn.execute_batch("PRAGMA user_version = 3").expect("回退版本失败");
        migrate(&conn).expect("迁移失败");
        let exists_after: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'watchlist_change'",
                [],
                |row| row.get(0),
            )
            .expect("查询表失败");
        assert_eq!(exists_after, 0, "迁移后 watchlist_change 应被删除");
    }

    #[test]
    fn money_flow_history_upsert_preserves_main_pct() {
        let conn = mem_conn();
        // 实时接口先写入当日真实占比
        conn.execute(
            "INSERT INTO money_flow
             (code, date, ts, main_net, main_pct, super_large_net, large_net, medium_net, small_net)
             VALUES ('600519', '2026-10-16', 1, 100.0, 7.5, 10.0, 20.0, 30.0, 40.0)",
            [],
        )
        .expect("插入实时资金流向失败");

        // 历史接口随后补写同一天（无占比，SQL 里 main_pct 固定 0）
        conn.execute(
            SQL_MONEY_FLOW_HISTORY_UPSERT,
            params!["600519", "2026-10-16", 2, 200.0, 21.0, 31.0, 41.0, 51.0],
        )
        .expect("历史资金流向 upsert 失败");

        let (main_net, main_pct, super_large): (f64, f64, f64) = conn
            .query_row(
                "SELECT main_net, main_pct, super_large_net FROM money_flow WHERE code = '600519'",
                [],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .expect("读取资金流向失败");
        // 历史接口的新数值生效，但 main_pct 保留实时接口的真实占比
        assert_eq!(main_net, 200.0);
        assert_eq!(super_large, 21.0);
        assert_eq!(main_pct, 7.5, "main_pct 不应被历史接口冲成 0");
    }

    #[test]
    fn kline_codes_groups_and_filters_min_bars() {
        let conn = mem_conn();
        let insert = |code: &str, period: &str, date: &str| {
            conn.execute(
                "INSERT INTO kline
                 (code, period, date, open, high, low, close, volume, turnover, updated_at)
                 VALUES (?1, ?2, ?3, 1, 1, 1, 1, 1, 0, 0)",
                params![code, period, date],
            )
            .expect("插入 K 线失败");
        };
        for i in 1..=3 {
            insert("600519", "day", &format!("2026-10-0{i}"));
        }
        // 其它周期不应混入日 K 候选
        insert("600519", "week", "2026-10-01");
        insert("000001", "day", "2026-10-01");
        insert("00700", "day", "2026-10-01");
        insert("00700", "day", "2026-10-02");
        // 最近一次行情快照的名称应被带出；旧快照不得覆盖新名称
        conn.execute(
            "INSERT INTO quote_snapshot (ts, code, name) VALUES (10, '600519', '旧名')",
            [],
        )
        .expect("插入旧快照失败");
        conn.execute(
            "INSERT INTO quote_snapshot (ts, code, name) VALUES (20, '600519', '贵州茅台')",
            [],
        )
        .expect("插入新快照失败");

        let got = kline_codes_on(&conn, "day", 2).expect("读取 K 线代码失败");
        assert_eq!(got.len(), 2, "只有 00700(2 根) 与 600519(3 根) 达标");
        assert_eq!(got[0].code, "00700", "按 code 升序");
        assert_eq!(got[0].bars, 2);
        assert_eq!(got[0].first_date, "2026-10-01");
        assert_eq!(got[0].last_date, "2026-10-02");
        assert_eq!(got[0].name, "");
        assert_eq!(got[1].code, "600519");
        assert_eq!(got[1].bars, 3, "周 K 不应计入日 K 根数");
        assert_eq!(got[1].name, "贵州茅台", "应取最近一次快照的名称");

        assert!(kline_codes_on(&conn, "day", 4).expect("读取失败").is_empty());
    }

    #[test]
    fn money_flow_history_upsert_inserts_when_absent() {
        let conn = mem_conn();
        conn.execute(
            SQL_MONEY_FLOW_HISTORY_UPSERT,
            params!["000001", "2026-10-16", 3, 50.0, 5.0, 6.0, 7.0, 8.0],
        )
        .expect("历史资金流向首次插入失败");
        let main_pct: f64 = conn
            .query_row(
                "SELECT main_pct FROM money_flow WHERE code = '000001'",
                [],
                |row| row.get(0),
            )
            .expect("读取资金流向失败");
        assert_eq!(main_pct, 0.0);
    }
}
