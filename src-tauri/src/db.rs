//! 本地历史库（SQLite / rusqlite）
//!
//! 落库内容：代码→名称 / 日K（按周期）/ 提醒事件
//!
//! 设计约束（见 PROJECT.md 约定 18）：
//!   - 库未初始化或 SQL 失败时只打印 stderr，**绝不影响**原命令返回（落库是尽力而为的旁路）
//!   - 代码→名称按 code 节流（>= 60s 才写），避免 30s 级批量刷新反复写盘
//!   - 事件类表以本地日期去重/归档，日期统一用 SQLite 内建 `date('now','+8 hours')`（UTC+8）计算，
//!     不引入 chrono，也不依赖前端传入日期
//!   - 启动时按保留天数清理（提醒事件 180 天），避免库无限增长

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};

use rusqlite::{params, Connection};

use crate::types::{
    AlertEventInput, DbStats, KlineCodeInfo, KlineItem, MomentumPoolInput, MomentumPoolRow,
    StockQuote,
};

const DB_FILENAME: &str = "stock-analysis.db";
/// v2：为各表的 ts 列补索引（prune 的 `DELETE ... WHERE ts < ?` 走全表扫描）
/// v3：删除 signal_event（「历史信号胜率」面板移除后该表已无读取方）
/// v4：删除 watchlist_change（只写无读，已无任何展示方）
/// v5：删除只写无读的 money_flow；quote_snapshot 收敛为 stock_name（代码→名称）
/// v6：新增多周期动量池快照表 momentum_pool（保留最近 50 个快照日）
const SCHEMA_VERSION: i64 = 6;
/// 同一只股票的名称最小写入间隔（秒）
const NAME_MIN_INTERVAL_SECS: i64 = 60;
/// 事件类表（提醒）保留天数
const EVENT_RETENTION_DAYS: i64 = 180;
/// 动量池快照保留的快照日数量（按 date 去重后的最近 N 天）
const MOMENTUM_RETENTION_DAYS: i64 = 50;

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
        CREATE TABLE IF NOT EXISTS stock_name (
            code TEXT PRIMARY KEY,
            name TEXT NOT NULL DEFAULT '',
            updated_at INTEGER NOT NULL DEFAULT 0
        );

        CREATE TABLE IF NOT EXISTS kline (
            code TEXT NOT NULL, period TEXT NOT NULL, date TEXT NOT NULL,
            open REAL NOT NULL DEFAULT 0, high REAL NOT NULL DEFAULT 0,
            low REAL NOT NULL DEFAULT 0, close REAL NOT NULL DEFAULT 0,
            volume REAL NOT NULL DEFAULT 0, turnover REAL NOT NULL DEFAULT 0,
            updated_at INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (code, period, date)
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
        CREATE INDEX IF NOT EXISTS idx_alert_event_ts ON alert_event(ts);

        -- v3：signal_event 已废弃（历史信号胜率面板移除后无读取方），升级时连同其索引一并删除
        DROP TABLE IF EXISTS signal_event;
        -- v4：watchlist_change 只写无读（无任何展示方），升级时删除旧表
        DROP TABLE IF EXISTS watchlist_change;
        -- v5：money_flow 只写无读，直接删除
        DROP TABLE IF EXISTS money_flow;

        -- v6：多周期动量池每日快照
        CREATE TABLE IF NOT EXISTS momentum_pool (
            date TEXT NOT NULL,
            code TEXT NOT NULL,
            name TEXT NOT NULL DEFAULT '',
            industry TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (date, code)
        );
        CREATE INDEX IF NOT EXISTS idx_momentum_pool_code ON momentum_pool(code, date);
        "#,
    )?;

    // v5：旧库的 quote_snapshot 只留「代码→名称」——有 ts 列说明是旧行情快照表，
    // 取每只代码最新一条名称搬进 stock_name 后删表（新库不会建 quote_snapshot）
    if has_column(conn, "quote_snapshot", "ts")? {
        conn.execute_batch(
            "INSERT OR REPLACE INTO stock_name (code, name, updated_at)
             SELECT code, name, MAX(ts) FROM quote_snapshot GROUP BY code;
             DROP TABLE quote_snapshot;",
        )?;
    }

    conn.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    Ok(())
}

/// 表是否存在指定列（PRAGMA table_info；表不存在返回空）
fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})"))?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        let name: String = row.get(1)?;
        if name == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn prune(conn: &Connection) -> rusqlite::Result<()> {
    let event_cutoff = now_secs() - EVENT_RETENTION_DAYS * 86400;
    conn.execute("DELETE FROM alert_event WHERE ts < ?1", params![event_cutoff])?;
    prune_momentum_pool(conn)?;
    Ok(())
}

/// 只保留最近的 MOMENTUM_RETENTION_DAYS 个快照日（按去重后的 date 计）
fn prune_momentum_pool(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute(
        "DELETE FROM momentum_pool WHERE date NOT IN (
             SELECT date FROM (
                 SELECT DISTINCT date FROM momentum_pool ORDER BY date DESC LIMIT ?1
             )
         )",
        params![MOMENTUM_RETENTION_DAYS],
    )?;
    Ok(())
}

// ---------------------------------------------------------------- 写入

/// 落代码→名称（按 code 60s 节流）。批量接口每轮调用一次；只存名称，不存行情历史。
pub fn record_quote_names(quotes: &[StockQuote]) {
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
                if q.code.is_empty() || q.name.is_empty() {
                    return false;
                }
                let prev = last.get(&q.code).copied().unwrap_or(0);
                if now - prev < NAME_MIN_INTERVAL_SECS {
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
    let ok = silent("股票名称", |conn| {
        let tx = conn.unchecked_transaction()?;
        {
            let mut stmt = tx.prepare_cached(
                "INSERT INTO stock_name (code, name, updated_at) VALUES (?1, ?2, ?3)
                 ON CONFLICT(code) DO UPDATE SET
                    name = excluded.name, updated_at = excluded.updated_at
                 WHERE stock_name.name <> excluded.name",
            )?;
            for q in &pending {
                stmt.execute(params![q.code, q.name, now])?;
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
        eprintln!("[db] 本轮 {written} 条名称未落库");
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

/// 落多周期动量池某日快照（同一天覆盖写入），并裁剪到最近 50 个快照日
pub fn save_momentum_snapshot(date: &str, items: &[MomentumPoolInput]) -> Result<usize, String> {
    if !is_iso_date(date) {
        return Err("快照日期格式无效（需 YYYY-MM-DD）".to_string());
    }
    fallible("保存动量池快照", |conn| {
        save_momentum_snapshot_on(conn, date, items)
    })
}

fn is_iso_date(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && b.iter()
            .enumerate()
            .all(|(i, ch)| i == 4 || i == 7 || ch.is_ascii_digit())
}

fn save_momentum_snapshot_on(
    conn: &Connection,
    date: &str,
    items: &[MomentumPoolInput],
) -> rusqlite::Result<usize> {
    let tx = conn.unchecked_transaction()?;
    let mut inserted = 0usize;
    {
        let mut del = tx.prepare("DELETE FROM momentum_pool WHERE date = ?1")?;
        del.execute(params![date])?;
        let mut ins = tx.prepare(
            "INSERT OR REPLACE INTO momentum_pool (date, code, name, industry)
             VALUES (?1, ?2, ?3, ?4)",
        )?;
        for item in items {
            let code = item.code.trim();
            if code.is_empty() {
                continue;
            }
            ins.execute(params![date, code, item.name, item.industry])?;
            inserted += 1;
        }
    }
    prune_momentum_pool(&tx)?;
    tx.commit()?;
    Ok(inserted)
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
                COALESCE((SELECT n.name FROM stock_name n WHERE n.code = k.code), '') AS name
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
            kline_rows: scalar_i64(conn, "SELECT COUNT(*) FROM kline")?,
            kline_codes: scalar_i64(conn, "SELECT COUNT(DISTINCT code) FROM kline")?,
            kline_first_date: scalar_str(conn, "SELECT MIN(date) FROM kline")?,
            kline_last_date: scalar_str(conn, "SELECT MAX(date) FROM kline")?,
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

/// 读取多周期动量池全部快照（最多 50 个快照日，按 date、code 升序）
pub fn momentum_history() -> Result<Vec<MomentumPoolRow>, String> {
    fallible("读取动量池历史", momentum_history_on)
}

fn momentum_history_on(conn: &Connection) -> rusqlite::Result<Vec<MomentumPoolRow>> {
    let mut stmt = conn.prepare(
        "SELECT date, code, name, industry FROM momentum_pool ORDER BY date ASC, code ASC",
    )?;
    let rows = stmt.query_map([], |row| {
        Ok(MomentumPoolRow {
            date: row.get(0)?,
            code: row.get(1)?,
            name: row.get(2)?,
            industry: row.get(3)?,
        })
    })?;
    rows.collect()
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

        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_alert_event_ts'",
                [],
                |row| row.get(0),
            )
            .expect("查询索引失败");
        assert_eq!(count, 1, "缺少 idx_alert_event_ts");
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
            "stock_name",
            "kline",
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
    fn migrate_v5_drops_money_flow_and_converts_quote_snapshot_to_stock_name() {
        // 模拟 v4 旧库：带 ts 列的行情快照 + money_flow 表
        let conn = mem_conn();
        conn.execute_batch(
            "CREATE TABLE quote_snapshot (
                ts INTEGER NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL DEFAULT '',
                PRIMARY KEY (code, ts)
             );
             INSERT INTO quote_snapshot (ts, code, name) VALUES (10, '600519', '旧名');
             INSERT INTO quote_snapshot (ts, code, name) VALUES (20, '600519', '贵州茅台');
             CREATE TABLE money_flow (code TEXT NOT NULL, date TEXT NOT NULL, PRIMARY KEY (code, date));
             PRAGMA user_version = 4;",
        )
        .expect("构造 v4 旧库失败");
        migrate(&conn).expect("迁移失败");

        let name: String = conn
            .query_row("SELECT name FROM stock_name WHERE code = '600519'", [], |r| r.get(0))
            .expect("stock_name 应保留最新名称");
        assert_eq!(name, "贵州茅台", "应取旧快照里 ts 最大的一条名称");

        for table in ["quote_snapshot", "money_flow"] {
            let exists: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?1",
                    params![table],
                    |row| row.get(0),
                )
                .expect("查询表失败");
            assert_eq!(exists, 0, "迁移后 {table} 应被删除");
        }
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
        conn.execute(
            "INSERT INTO stock_name (code, name, updated_at) VALUES ('600519', '贵州茅台', 20)",
            [],
        )
        .expect("插入名称失败");

        let got = kline_codes_on(&conn, "day", 2).expect("读取 K 线代码失败");
        assert_eq!(got.len(), 2, "只有 00700(2 根) 与 600519(3 根) 达标");
        assert_eq!(got[0].code, "00700", "按 code 升序");
        assert_eq!(got[0].bars, 2);
        assert_eq!(got[0].first_date, "2026-10-01");
        assert_eq!(got[0].last_date, "2026-10-02");
        assert_eq!(got[0].name, "");
        assert_eq!(got[1].code, "600519");
        assert_eq!(got[1].bars, 3, "周 K 不应计入日 K 根数");
        assert_eq!(got[1].name, "贵州茅台", "应带出 stock_name 里的名称");

        assert!(kline_codes_on(&conn, "day", 4).expect("读取失败").is_empty());
    }

    #[test]
    fn migrate_creates_momentum_pool() {
        let conn = mem_conn();
        let count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = 'momentum_pool'",
                [],
                |row| row.get(0),
            )
            .expect("查询表失败");
        assert_eq!(count, 1);
    }

    #[test]
    fn save_momentum_snapshot_replaces_same_date() {
        let conn = mem_conn();
        let item = |code: &str, name: &str, industry: &str| MomentumPoolInput {
            code: code.to_string(),
            name: name.to_string(),
            industry: industry.to_string(),
        };
        save_momentum_snapshot_on(
            &conn,
            "2026-12-17",
            &[item("600519", "贵州茅台", "食品饮料"), item("000001", "平安银行", "银行")],
        )
        .expect("写入失败");
        save_momentum_snapshot_on(&conn, "2026-12-17", &[item("600519", "贵州茅台", "食品饮料")])
            .expect("覆盖写入失败");
        let rows = momentum_history_on(&conn).expect("读取失败");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].code, "600519");
        assert_eq!(rows[0].industry, "食品饮料");
    }

    #[test]
    fn save_momentum_snapshot_prunes_to_latest_50_dates() {
        let conn = mem_conn();
        let item = MomentumPoolInput {
            code: "600519".to_string(),
            name: "贵州茅台".to_string(),
            industry: "食品饮料".to_string(),
        };
        let dates: Vec<String> = (1..=31)
            .map(|d| format!("2026-01-{d:02}"))
            .chain((1..=21).map(|d| format!("2026-02-{d:02}")))
            .collect();
        assert_eq!(dates.len(), 52);
        for date in &dates {
            save_momentum_snapshot_on(&conn, date, std::slice::from_ref(&item)).expect("写入失败");
        }
        let rows = momentum_history_on(&conn).expect("读取失败");
        let kept_dates: Vec<String> = rows.into_iter().map(|r| r.date).collect();
        assert_eq!(kept_dates.len(), 50);
        assert_eq!(kept_dates.first().map(String::as_str), Some("2026-01-03"));
        assert_eq!(kept_dates.last().map(String::as_str), Some("2026-02-21"));
    }

    #[test]
    fn is_iso_date_rejects_bad_dates() {
        assert!(is_iso_date("2026-12-17"));
        assert!(!is_iso_date("2026-1-7"));
        assert!(!is_iso_date("20261217"));
        assert!(!is_iso_date(""));
    }
}
