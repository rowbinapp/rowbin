//! The child only sees broker-approved inputs. Trusted scan and export
//! templates are separate from the user's SELECT.
use super::{
    Action, Projection, Request, Schema, Source, View,
    sql::{self, ident, literal},
    worker::slot_path,
};
use anyhow::{Context, Result, ensure};
use duckdb::{
    Connection,
    arrow::{
        datatypes::DataType,
        util::display::{ArrayFormatter, FormatOptions},
    },
};
use serde_json::{Value, json};
use std::{
    fs::File,
    io::{Read, Seek},
};

const WIDE_CSV_THRESHOLD: usize = 4096;
const PAGE_COLUMNS: usize = 256;

fn csv_input(path: &str) -> Result<File> {
    // On macOS opening /dev/fd/N duplicates the descriptor, including the
    // cursor position left by an earlier scan.
    let mut file = File::open(path)?;
    file.rewind()?;
    Ok(file)
}

fn describe(db: &Connection, scan: &str) -> Result<(Vec<String>, Vec<String>)> {
    let mut stmt = db.prepare(&format!("DESCRIBE SELECT * FROM {scan}"))?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))?
        .collect::<duckdb::Result<Vec<_>>>()?;
    ensure!(
        !rows.is_empty() && rows.len() <= 32768,
        "Choose a dataset with 1 to 32,768 columns"
    );
    Ok(rows.into_iter().unzip())
}

// DuckDB's CSV sniffer reserves a vector per column. At 16,385 columns
// even a single row can exhaust the worker's memory budget. Infer the same
// three candidate types one record at a time for very wide inputs.
fn wide_types(file: &str, sep: u8, width: usize) -> Result<Vec<String>> {
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(sep)
        .flexible(true)
        .from_reader(csv_input(file)?);
    let mut record = csv::StringRecord::new();
    let mut types = vec![None; width];
    while reader.read_record(&mut record)? {
        ensure!(record.len() <= width, "CSV layout changed");
        for (kind, value) in types.iter_mut().zip(&record) {
            if value.is_empty() || *kind == Some("VARCHAR") {
                continue;
            }
            let unsigned = value.trim_start_matches(['-', '+']);
            if unsigned.starts_with('0')
                && unsigned.as_bytes().get(1).is_some_and(u8::is_ascii_digit)
            {
                *kind = Some("VARCHAR");
            } else if value.parse::<i64>().is_ok() {
                kind.get_or_insert("BIGINT");
            } else if value.contains(['.', 'e', 'E'])
                && value.parse::<f64>().is_ok_and(f64::is_finite)
            {
                *kind = Some("DOUBLE");
            } else {
                *kind = Some("VARCHAR");
            }
        }
    }
    Ok(types
        .into_iter()
        .map(|t| t.unwrap_or("VARCHAR").to_owned())
        .collect())
}

fn bind(db: &Connection, alias: &str, source: Source) -> Result<Schema> {
    let file = slot_path(source.slot);
    let (scan, schema, start) = if let Some(super::CsvLayout { sep, rows, width }) = source.csv {
        let delim = literal(&(sep as char).to_string());
        let options = format!(
            "'{file}', delim={delim}, header=true, null_padding=true, strict_mode=true, parallel=false, compression='none', quote='\"', escape='\"'"
        );
        let schema = if let Some(schema) = source.schema {
            schema
        } else {
            ensure!(
                (1..=32768).contains(&width),
                "Choose a dataset with 1 to 32,768 columns"
            );
            let types = if width > WIDE_CSV_THRESHOLD {
                wide_types(&file, sep, width)?
            } else {
                let sniff = format!(
                    "read_csv({options}, auto_type_candidates=['BIGINT','DOUBLE','VARCHAR'], sample_size=-1)"
                );
                describe(db, &sniff)?.1
            };
            ensure!(
                types.len() == width,
                "CSV columns are inconsistent. Check quoting and the delimiter."
            );
            let mut reader = csv::ReaderBuilder::new()
                .delimiter(sep)
                .from_reader(csv_input(&file)?.take(1024 * 1024));
            let mut columns: Vec<_> = reader.headers()?.iter().map(str::to_owned).collect();
            ensure!(
                reader.position().byte() < 1024 * 1024,
                "CSV header exceeds 1 MiB"
            );
            crate::query::normalize_headers(&mut columns, width);
            Schema {
                columns,
                types,
                rows: rows as u64,
            }
        };
        let cols = schema
            .columns
            .iter()
            .zip(&schema.types)
            .map(|(k, t)| format!("{}:{}", literal(k), literal(t)))
            .collect::<Vec<_>>()
            .join(",");
        (
            format!("read_csv({options},auto_detect=false,columns={{{cols}}})"),
            schema,
            1,
        )
    } else {
        let scan = format!("read_parquet('{file}',hive_partitioning=false)");
        let (mut columns, types) = describe(db, &scan)?;
        let rows = db.query_row(&format!("SELECT count(*) FROM {scan}"), [], |r| {
            r.get::<_, u64>(0)
        })?;
        let width = columns.len();
        crate::query::normalize_headers(&mut columns, width);
        (
            scan,
            Schema {
                columns,
                types,
                rows,
            },
            0,
        )
    };
    let names = schema
        .columns
        .iter()
        .map(|s| ident(s))
        .collect::<Vec<_>>()
        .join(",");
    ensure!(
        names.len() < 1024 * 1024 && !names.contains('\0'),
        "Invalid or oversized column names"
    );
    db.execute_batch(&format!("CREATE TEMP VIEW {alias} AS SELECT row_number() OVER () + {start} AS _row, * FROM {scan} AS raw({names})"))?;
    Ok(schema)
}

pub(super) fn execute(req: Request) -> Result<Value> {
    let mut paths: Vec<_> = req
        .sources
        .iter()
        .map(|s| literal(&slot_path(s.slot)))
        .collect();
    if let Action::Query {
        export: Some(n), ..
    } = &req.action
    {
        paths.push(literal(&slot_path(*n)));
    }
    ensure!(
        (1..=12).contains(&req.sources.len()),
        "Choose one to twelve sources"
    );
    let wide = req.sources[0]
        .csv
        .as_ref()
        .filter(|layout| layout.width > WIDE_CSV_THRESHOLD)
        .map(|layout| (req.sources[0].slot, layout.sep));
    // With ordered COPY, parallel sinks can buffer most of the result while
    // waiting for earlier batches. One writer streams in order at fixed cost.
    let exporting = matches!(
        &req.action,
        Action::Query {
            export: Some(_),
            ..
        }
    );
    let threads = if wide.is_some() || exporting { 1 } else { 4 };
    let db = Connection::open_in_memory()?;
    db.execute_batch(&format!(
        "SET threads={threads};
        SET memory_limit='512MiB';
        SET temp_directory='./spill';
        SET max_temp_directory_size='2GiB';
        SET enable_progress_bar=false;
        SET preserve_insertion_order=true;
        SET autoinstall_known_extensions=false;
        SET autoload_known_extensions=false;
        SET allow_community_extensions=false;
        SET allow_persistent_secrets=false;
        SET enable_external_file_cache=false;
        SET allowed_paths=[{}];
        SET enable_external_access=false;
        SET lock_configuration=true;",
        paths.join(",")
    ))?;
    let schemas = req
        .sources
        .into_iter()
        .enumerate()
        .map(|(i, source)| bind(&db, &sql::alias(i), source))
        .collect::<Result<Vec<_>>>()?;
    let mut result = match req.action {
        Action::Query {
            projection,
            limit,
            export,
        } => {
            let (query, csv_view) = match projection {
                Projection::Sql(sql) => (sql::checked(&sql, schemas.len())?, None),
                Projection::View(view) => {
                    ensure!(
                        export.is_some() && schemas.len() == 1,
                        "Invalid view export"
                    );
                    let (filter, order) = view.clauses(&schemas[0])?;
                    let fields = if wide.is_some() {
                        "_row"
                    } else {
                        "* EXCLUDE (_row)"
                    };
                    (format!("SELECT {fields} FROM data {filter} {order}"), wide)
                }
            };
            if query.to_ascii_lowercase().contains("rowbin_matches") {
                register_search(&db, &schemas[0])?;
            }
            if let (Some((input, sep)), Some(n)) = (csv_view, export) {
                let count = export_wide_csv(&db, &query, &schemas[0], input, sep, n)?;
                json!({"exported":count})
            } else if let Some(n) = export {
                let copy = format!(
                    "COPY ({query}) TO '{}' (FORMAT CSV, HEADER TRUE, USE_TMP_FILE false)",
                    slot_path(n)
                );
                let count = db.query_row(&copy, [], |r| r.get::<_, u64>(0))?;
                json!({"exported":count})
            } else {
                let (columns, rows, truncated) = read(
                    &db,
                    &format!("SELECT * FROM ({query}) AS result LIMIT {}", limit + 1),
                    limit,
                )?;
                json!({"columns":columns,"rows":rows,"truncated":truncated})
            }
        }
        Action::Inspect {
            view,
            offset,
            column_offset,
            limit,
            stats,
        } => {
            let schema = &schemas[0];
            let (view_filter, order) = view.clauses(schema)?;
            let filter = prepare_filter(&db, schema, &view_filter)?;
            let matched = if filter.is_empty() {
                schema.rows
            } else {
                db.query_row(&format!("SELECT count(*) FROM data {filter}"), [], |r| {
                    r.get::<_, u64>(0)
                })?
            };
            ensure!(
                column_offset < schema.columns.len(),
                "Column offset is outside the dataset"
            );
            let width = (schema.columns.len() - column_offset).min(PAGE_COLUMNS);
            let limit = limit.min(32_768 / width);
            let names = schema.columns[column_offset..column_offset + width]
                .iter()
                .map(|s| ident(s))
                .collect::<Vec<_>>()
                .join(",");
            let (_, values, truncated) = read(
                &db,
                &format!(
                    "SELECT _row,{names} FROM data {filter} {order} LIMIT {limit} OFFSET {offset}"
                ),
                limit,
            )?;
            let rows = values
                .into_iter()
                .map(|mut row| {
                    let index = row.remove(0);
                    json!({"row":index,"cells":row})
                })
                .collect::<Vec<_>>();
            let stats = stats
                .map(|name| statistics(&db, schema, &name, &filter))
                .transpose()?;
            let fields = if width == schema.columns.len() {
                "*".to_string()
            } else {
                format!("_row,{names}")
            };
            let view_sql = format!("SELECT {fields} FROM data {view_filter} {order}");
            json!({"rows":rows,"total":schema.rows,"matched":matched,"columns":schema.columns.len(),"offset":offset,"viewSql":view_sql.trim_end(),
                "firstColumn":column_offset+1,"stats":stats,"truncated":truncated || width<schema.columns.len(),"pageSize":limit})
        }
        Action::Calculation(options) => {
            let schema = &schemas[0];
            let predicate = prepare_filter(
                &db,
                schema,
                &filter(schema, options["search"].as_str().unwrap_or_default())?,
            )?;
            super::plot::calculation(&db, schema, &options, &predicate)?
        }
        Action::Chart { spec, search } => {
            let predicate = prepare_filter(&db, &schemas[0], &filter(&schemas[0], &search)?)?;
            super::plot::summarize(&db, &schemas[0], &spec, &predicate)?
        }
    };
    result["sources"] = json!(schemas);
    Ok(result)
}

impl View {
    fn clauses(&self, schema: &Schema) -> Result<(String, String)> {
        let order = if let Some(key) = &self.sort {
            schema.index(key)?;
            format!(
                "ORDER BY {} {} NULLS LAST, _row",
                ident(key),
                if self.descending { "DESC" } else { "ASC" }
            )
        } else {
            String::new()
        };
        Ok((filter(schema, &self.search)?, order))
    }
}

impl Schema {
    pub(super) fn index(&self, key: &str) -> Result<usize> {
        self.columns
            .iter()
            .position(|s| s == key)
            .context("Choose an existing dataset column")
    }
    pub(super) fn numeric(&self, i: usize) -> bool {
        let t = &self.types[i];
        matches!(
            t.strip_prefix('U').unwrap_or(t),
            "TINYINT" | "SMALLINT" | "INTEGER" | "BIGINT" | "HUGEINT" | "FLOAT" | "DOUBLE" | "REAL"
        ) || t.starts_with("DECIMAL(")
    }
}
fn filter(schema: &Schema, search: &str) -> Result<String> {
    if search.is_empty() {
        return Ok(String::new());
    }
    ensure!(
        search.len() <= 1024 && !search.contains('\0'),
        "Use a shorter search"
    );
    let needle = literal(search);
    if schema.columns.len() > PAGE_COLUMNS || schema.columns.len() * needle.len() > 8192 {
        return Ok(format!("WHERE rowbin_matches(_row, {needle})"));
    }
    Ok(format!("WHERE {}", contains_any(&schema.columns, &needle)))
}
fn contains_any(columns: &[String], needle: &str) -> String {
    columns
        .iter()
        .map(|k| {
            format!(
                "contains(lower(CAST({} AS VARCHAR)),lower({needle}))",
                ident(k)
            )
        })
        .collect::<Vec<_>>()
        .join(" OR ")
}

// Keep search SQL small enough to rerun in the editor. Each branch projects
// a bounded group of columns, even when a CSV has tens of thousands of them.
fn register_search(db: &Connection, schema: &Schema) -> Result<()> {
    // Macro parameters share a namespace with user headers.
    let param = |base: &str| {
        let mut key = base.to_owned();
        while schema.columns.iter().any(|c| c.eq_ignore_ascii_case(&key)) {
            key.push('_');
        }
        key
    };
    let term = param("__rowbin_term");
    let id = param("__rowbin_id");
    let branches = schema
        .columns
        .chunks(2048)
        .map(|columns| {
            format!(
                "SELECT _row FROM data WHERE {}",
                contains_any(columns, &term)
            )
        })
        .collect::<Vec<_>>()
        .join(" UNION ALL ");
    db.execute_batch(&format!(
        "CREATE TEMP MACRO rowbin_matches({id},{term}) AS ({id} IN ({branches}))"
    ))?;
    Ok(())
}

// Compute wide matches just once for the count, page, statistics and chart.
fn prepare_filter(db: &Connection, schema: &Schema, predicate: &str) -> Result<String> {
    if !predicate.starts_with("WHERE rowbin_matches(") {
        return Ok(predicate.to_owned());
    }
    register_search(db, schema)?;
    db.execute_batch(&format!(
        "CREATE TEMP TABLE matched_rows AS SELECT _row FROM data {predicate}"
    ))?;
    Ok("WHERE _row IN (SELECT _row FROM matched_rows)".to_string())
}

// A vector per column would exceed the engine budget for a full-width COPY.
// Let DuckDB select and order the row IDs, then stream the original fields
// in that order. Record positions are byte offsets, including quoted lines.
fn export_wide_csv(
    db: &Connection,
    query: &str,
    schema: &Schema,
    input: i32,
    sep: u8,
    output: i32,
) -> Result<u64> {
    let ids = db
        .prepare(query)?
        .query_map([], |row| row.get::<_, usize>(0))?
        .collect::<duckdb::Result<Vec<_>>>()?;
    let mut reader = csv::ReaderBuilder::new()
        .delimiter(sep)
        .flexible(true)
        .from_reader(csv_input(&slot_path(input))?);
    let mut positions = vec![];
    let mut row = csv::ByteRecord::new();
    while reader.read_byte_record(&mut row)? {
        positions.push(row.position().context("Missing CSV row position")?.clone());
    }
    let mut writer = csv::Writer::from_writer(File::options().write(true).open(slot_path(output))?);
    writer.write_record(&schema.columns)?;
    for id in &ids {
        let pos = id
            .checked_sub(2)
            .and_then(|i| positions.get(i))
            .context("CSV row changed")?;
        reader.seek(pos.clone())?;
        ensure!(reader.read_byte_record(&mut row)?, "CSV row changed");
        while row.len() < schema.columns.len() {
            row.push_field(b"");
        }
        writer.write_byte_record(&row)?;
    }
    writer.flush()?;
    Ok(ids.len() as u64)
}
fn statistics(db: &Connection, schema: &Schema, name: &str, filter: &str) -> Result<Value> {
    let i = schema.index(name)?;
    let c = ident(name);
    let sum = if schema.numeric(i) {
        format!("sum({c})")
    } else {
        "NULL".into()
    };
    let avg = if schema.numeric(i) {
        format!("avg({c})")
    } else {
        "NULL".into()
    };
    let (_, v, _) = read(
        db,
        &format!(
            "SELECT count(*)-count({c}),approx_count_distinct({c}),min({c}),max({c}),{avg},{sum} FROM data {filter}"
        ),
        1,
    )?;
    let row = &v[0];
    Ok(
        json!({"column":name,"type":schema.types[i],"nulls":row[0],"approxDistinct":row[1],"min":row[2],"max":row[3],"mean":row[4],"sum":row[5],"numeric":schema.numeric(i)}),
    )
}

// Stream Arrow batches into a bounded transport preview. Keep large integer
// identifiers and exact decimals as strings when JS cannot represent them.
pub(super) fn read(
    db: &Connection,
    sql: &str,
    limit: usize,
) -> Result<(Vec<String>, Vec<Vec<Value>>, bool)> {
    let mut stmt = db.prepare(sql)?;
    let stream = stmt.stream_arrow([])?;
    let schema = stream.get_schema();
    let columns: Vec<_> = schema.fields().iter().map(|f| f.name().clone()).collect();
    ensure!(columns.len() <= 32769, "Select fewer columns");
    let mut rows = vec![];
    let mut size = 0;
    let options = FormatOptions::default();
    for batch in stream {
        let batch = batch?;
        let formatters = batch
            .columns()
            .iter()
            .map(|a| ArrayFormatter::try_new(a.as_ref(), &options))
            .collect::<Result<Vec<_>, _>>()?;
        for i in 0..batch.num_rows() {
            if rows.len() == limit {
                return Ok((columns, rows, true));
            }
            let mut row = Vec::with_capacity(columns.len());
            for (c, f) in batch.columns().iter().zip(&formatters) {
                if c.is_null(i) {
                    row.push(Value::Null);
                    continue;
                }
                let mut value = String::new();
                f.value(i).write(&mut value)?;
                ensure!(
                    value.len() <= 1024 * 1024,
                    "A result cell exceeds 1 MiB. Select fewer fields or shorten the value."
                );
                let t = c.data_type();
                row.push(if t == &DataType::Boolean {
                    json!(value == "true")
                } else if t.is_integer() || t.is_decimal() {
                    if let Ok(n) = value.parse::<i64>()
                        && n.unsigned_abs() <= 9_007_199_254_740_991
                    {
                        json!(n)
                    } else {
                        json!(value)
                    }
                } else if t.is_floating() {
                    let n = value.parse::<f64>()?;
                    if n.is_finite() {
                        json!(n)
                    } else {
                        json!(value)
                    }
                } else if matches!(
                    t,
                    DataType::Binary
                        | DataType::LargeBinary
                        | DataType::BinaryView
                        | DataType::FixedSizeBinary(_)
                ) {
                    // Arrow formats binary as lowercase hexadecimal.
                    Value::String(format!("0x{value}"))
                } else {
                    Value::String(value)
                });
            }
            size += serde_json::to_vec(&row)?.len();
            if size > 4 * 1024 * 1024 {
                ensure!(
                    !rows.is_empty(),
                    "A result row exceeds 4 MiB. Select fewer columns."
                );
                return Ok((columns, rows, true));
            }
            rows.push(row);
        }
    }
    Ok((columns, rows, false))
}
