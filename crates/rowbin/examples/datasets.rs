//! Reproduce the dataset benchmark on a Mac with
//! cargo run --locked --release -p rowbin --example datasets
//! Each case gets a fresh process and profile, so no schema caches are shared.
use anyhow::{Result, ensure};
use rowbin::{query, store::Store};
use serde_json::{Value, json};
use std::{env, path::Path, process::Command, time::Instant};

const SQL: &str = "SELECT region, count(*) AS orders, sum(units) AS units FROM data GROUP BY region ORDER BY region";

#[cfg(windows)]
fn peak_mib(_: bool) -> Result<Option<u64>> {
    // getrusage is Unix-only. Keep the timings without claiming an RSS value.
    Ok(None)
}
#[cfg(unix)]
fn peak_mib(children: bool) -> Result<Option<u64>> {
    let who = if children {
        libc::RUSAGE_CHILDREN
    } else {
        libc::RUSAGE_SELF
    };
    let mut ru = std::mem::MaybeUninit::<libc::rusage>::uninit();
    // SAFETY: getrusage writes a complete rusage structure on success.
    let usage = unsafe {
        ensure!(
            libc::getrusage(who, ru.as_mut_ptr()) == 0,
            "getrusage failed"
        );
        ru.assume_init()
    };
    let scale = if cfg!(target_os = "macos") {
        1024 * 1024
    } else {
        1024
    };
    Ok(Some(usage.ru_maxrss as u64 / scale))
}
fn measure(path: &Path, engine: &str, n: u64) -> Result<()> {
    let dir = tempfile::tempdir()?;
    let store = Store::start(dir.path())?;
    let run = |sql: &str| query::run(&store, &json!({"path":path,"sql":sql,"engine":engine}));
    let start = Instant::now();
    let first = run("SELECT * FROM data LIMIT 80")?;
    let open = start.elapsed().as_millis();
    ensure!(first["rows"].as_array().unwrap().len() == 80);
    let mut times = vec![];
    for _ in 0..3 {
        let start = Instant::now();
        let result = run(SQL)?;
        times.push(start.elapsed().as_millis());
        let groups = result["rows"].as_array().unwrap();
        ensure!(groups.len() == 4);
        ensure!(groups.iter().map(|r| r[1].as_u64().unwrap()).sum::<u64>() == n);
        ensure!(groups.iter().map(|r| r[2].as_u64().unwrap()).sum::<u64>() == n * 25 + n / 2);
    }
    times.sort();
    let ext = path.extension().and_then(|s| s.to_str());
    let mut report = json!({"engine":engine,"rows":n,"file":ext,"first80_ms":open,"group_ms":times[1],
        "main_peak_MiB":peak_mib(false)?,"worker_peak_MiB":peak_mib(true)?});
    if engine == "duckdb" {
        let rt = tokio::runtime::Runtime::new()?;
        let service = rowbin::jobs::Runtime::new(store.clone());
        let start = Instant::now();
        let receipt = rt.block_on(service.dispatch(json!({
            "op":"datasetCalculation", "path":path, "sum":"units",
            "search":"North", "section":"included", "limit":50
        })))?;
        ensure!(
            receipt["counts"]["included"] == n / 4 && receipt["counts"]["filtered"] == 3 * n / 4
        );
        ensure!(receipt["items"].as_array().unwrap().len() == 50 && receipt["hasMore"] == true);
        ensure!(receipt["value"].as_f64() == Some((n / 4 * 25) as f64));
        report["calculation_ms"] = json!(start.elapsed().as_millis());
        report["worker_peak_MiB"] = json!(peak_mib(true)?);
        report["main_peak_MiB"] = json!(peak_mib(false)?);
    }
    // Check that a full export stays ordered and readable well beyond the
    // preview and editable-file limits. Keep it outside the query measurements.
    if n == 10_000_000 && ext == Some("csv") && engine == "duckdb" {
        let out = dir.path().join("full.csv");
        let start = Instant::now();
        let result = query::run(
            &store,
            &json!({
                "op":"datasetExport", "path":path, "engine":engine, "to":out,
                "sql":"SELECT id,region,units FROM data"
            }),
        )?;
        report["export_ms"] = json!(start.elapsed().as_millis());
        ensure!(result["exported"] == n);
        ensure!(std::fs::metadata(&out)?.len() == std::fs::metadata(path)?.len());
        let reopened = query::run(
            &store,
            &json!({"path":out,"sql":"SELECT count(*) FROM data"}),
        )?;
        ensure!(reopened["rows"][0][0] == n);
        ensure!(
            result["sources"][0]["revision"] == reopened["sources"][0]["revision"],
            "Export changed the CSV values or their order"
        );
    }
    println!("{report}");
    Ok(())
}

fn main() -> Result<()> {
    let args = env::args().collect::<Vec<_>>();
    if args.get(1).is_some_and(|a| a == "analytics-worker") {
        return rowbin::analytics::main();
    }
    if args.len() == 4 {
        return measure(Path::new(&args[1]), &args[2], args[3].parse()?);
    }
    let dir = tempfile::tempdir()?;
    let db = duckdb::Connection::open_in_memory()?;
    for n in [100_000, 1_000_000, 10_000_000] {
        for (ext, format) in [("csv", "CSV, HEADER true"), ("parquet", "PARQUET")] {
            let file = dir.path().join(format!("{n}.{ext}"));
            let literal = file.to_string_lossy().replace('\'', "''");
            db.execute_batch(&format!("COPY (SELECT i AS id, ['North','South','West','East'][1+i%4] AS region, 1+i%50 AS units FROM range({n}) source(i)) TO '{literal}' (FORMAT {format})"))?;
            for engine in ["sqlite", "duckdb"] {
                if engine == "sqlite" && ext == "parquet" {
                    continue;
                }
                let result = Command::new(env::current_exe()?)
                    .arg(&file)
                    .arg(engine)
                    .arg(n.to_string())
                    .output()?;
                if !result.status.success() {
                    let err = String::from_utf8_lossy(&result.stderr);
                    ensure!(
                        n == 10_000_000 && engine == "sqlite" && err.contains("needs DuckDB"),
                        "{err}"
                    );
                    println!(
                        "{}",
                        json!({"engine":engine,"rows":n,"file":ext,"error":"exceeds the editable grid limits"})
                    );
                    continue;
                }
                println!("{}", serde_json::from_slice::<Value>(&result.stdout)?);
            }
        }
    }
    Ok(())
}
