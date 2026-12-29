//! Only a single, validated query over explicitly bound sources reaches DuckDB.
//! Never concatenate user SQL into a batch. Execute the rendered tree inside
//! a subquery, after external access has been disabled and settings locked.
use anyhow::{Result, bail, ensure};
use sqlparser::{
    ast::{Expr, ObjectName, Query, Select, SetExpr, Statement, TableFactor, Visit, Visitor},
    dialect::DuckDbDialect,
    parser::Parser,
};
use std::ops::ControlFlow::{self, Break, Continue};

pub(super) fn alias(index: usize) -> String {
    if index == 0 {
        "data".into()
    } else {
        format!("data{}", index + 1)
    }
}
pub(super) fn ident(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}
pub(super) fn literal(value: &str) -> String {
    format!("'{}'", value.replace('\'', "''"))
}

pub(super) fn checked(sql: &str, count: usize) -> Result<String> {
    ensure!(
        sql.len() <= 32768 && !sql.contains('\0'),
        "Use a shorter SELECT statement"
    );
    let statements = Parser::parse_sql(&DuckDbDialect {}, sql)?;
    let [Statement::Query(query)] = statements.as_slice() else {
        bail!("Only one read-only SELECT is allowed")
    };
    let mut policy = Policy {
        tables: (0..count).map(alias).collect(),
        scopes: vec![],
    };
    if let Break(reason) = query.visit(&mut policy) {
        bail!(reason);
    }
    // Render the single accepted AST. Punctuation in a filter value or quoted
    // column name belongs to the value, not to the statement boundary.
    Ok(query.to_string())
}

fn name(n: &ObjectName) -> Option<String> {
    let [part] = n.0.as_slice() else { return None };
    Some(part.as_ident()?.value.to_ascii_lowercase())
}
fn select(body: &SetExpr) -> bool {
    match body {
        SetExpr::Select(_) | SetExpr::Query(_) => true,
        SetExpr::SetOperation { left, right, .. } => select(left) && select(right),
        _ => false,
    }
}

struct Policy {
    tables: Vec<String>,
    scopes: Vec<usize>,
}
type Check = ControlFlow<&'static str>;
impl Visitor for Policy {
    type Break = &'static str;
    fn pre_visit_query(&mut self, q: &Query) -> Check {
        if !select(&q.body)
            || !q.locks.is_empty()
            || q.for_clause.is_some()
            || q.settings.is_some()
            || q.format_clause.is_some()
            || !q.pipe_operators.is_empty()
        {
            return Break("Only read-only SELECT queries are allowed");
        }
        self.scopes.push(self.tables.len());
        if let Some(with) = &q.with {
            if with.recursive {
                return Break("Recursive queries are unavailable");
            }
            for c in &with.cte_tables {
                let key = c.alias.name.value.to_ascii_lowercase();
                if !key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    || key.starts_with("duckdb_")
                    || key.starts_with("sqlite_")
                    || key.starts_with("pg_")
                {
                    return Break("Use a simple name for the common table expression");
                }
                self.tables.push(key);
            }
        }
        Continue(())
    }
    fn post_visit_query(&mut self, _: &Query) -> Check {
        self.tables.truncate(self.scopes.pop().unwrap());
        Continue(())
    }
    fn pre_visit_select(&mut self, s: &Select) -> Check {
        if s.into.is_some()
            || !s.lateral_views.is_empty()
            || !s.connect_by.is_empty()
            || !s.optimizer_hints.is_empty()
        {
            return Break("Only read-only SELECT queries are allowed");
        }
        Continue(())
    }
    fn pre_visit_table_factor(&mut self, t: &TableFactor) -> Check {
        match t {
            TableFactor::Table {
                name: n,
                args: None,
                version: None,
                with_hints,
                ..
            } if with_hints.is_empty() && name(n).is_some_and(|s| self.tables.contains(&s)) => {
                Continue(())
            }
            TableFactor::Derived { .. } | TableFactor::NestedJoin { .. } => Continue(()),
            _ => Break(
                "Query only attached tables (data, data2, …). File and table functions are disabled.",
            ),
        }
    }
    fn pre_visit_expr(&mut self, expr: &Expr) -> Check {
        use Expr::*;
        match expr {
            Function(f)
                if name(&f.name).is_some_and(|n| {
                    matches!(
                        n.as_str(),
                        "abs"
                            | "avg"
                            | "count"
                            | "count_if"
                            | "max"
                            | "min"
                            | "sum"
                            | "median"
                            | "mode"
                            | "stddev"
                            | "stddev_pop"
                            | "variance"
                            | "quantile_cont"
                            | "quantile_disc"
                            | "approx_count_distinct"
                            | "first"
                            | "last"
                            | "coalesce"
                            | "nullif"
                            | "ifnull"
                            | "round"
                            | "length"
                            | "lower"
                            | "upper"
                            | "trim"
                            | "ltrim"
                            | "rtrim"
                            | "instr"
                            | "replace"
                            | "substr"
                            | "substring"
                            | "concat"
                            | "concat_ws"
                            | "contains"
                            | "rowbin_matches"
                            | "starts_with"
                            | "ends_with"
                            | "split_part"
                            | "left"
                            | "right"
                            | "string_agg"
                            | "group_concat"
                            | "date"
                            | "time"
                            | "date_part"
                            | "date_diff"
                            | "date_trunc"
                            | "year"
                            | "month"
                            | "day"
                            | "strftime"
                            | "strptime"
                            | "try_strptime"
                            | "row_number"
                            | "rank"
                            | "dense_rank"
                            | "lag"
                            | "lead"
                            | "first_value"
                            | "last_value"
                            | "ntile"
                            | "typeof"
                            | "if"
                            | "isfinite"
                            | "greatest"
                            | "least"
                            | "floor"
                            | "ceil"
                            | "sqrt"
                            | "pow"
                            | "power"
                            | "log"
                            | "ln"
                            | "exp"
                            | "sign"
                            | "trunc"
                            | "mod"
                    )
                }) =>
            {
                Continue(())
            }
            Identifier(_)
            | CompoundIdentifier(_)
            | IsFalse(_)
            | IsNotFalse(_)
            | IsTrue(_)
            | IsNotTrue(_)
            | IsNull(_)
            | IsNotNull(_)
            | IsUnknown(_)
            | IsNotUnknown(_)
            | IsDistinctFrom(..)
            | IsNotDistinctFrom(..)
            | In { .. }
            | Between { .. }
            | BinaryOp { .. }
            | Like { .. }
            | ILike { .. }
            | UnaryOp { .. }
            | Cast { .. }
            | Extract { .. }
            | Ceil { .. }
            | Floor { .. }
            | Position { .. }
            | Substring { .. }
            | Trim { .. }
            | Nested(_)
            | Value(_)
            | TypedString(_)
            | Case { .. }
            | Exists { .. }
            | Subquery(_)
            | GroupingSets(_)
            | Cube(_)
            | Rollup(_)
            | Tuple(_)
            | Interval(_)
            | Wildcard(_)
            | QualifiedWildcard(..) => Continue(()),
            _ => Break("Function or expression is unavailable in read-only dataset SQL"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_permitted_sources() {
        for sql in [
            "SELECT * FROM data",
            "SELECT \"Order; ID\" FROM data WHERE name='O''Neil; Goods'",
            "WITH groups AS (SELECT a, sum(b) AS s FROM data GROUP BY a) SELECT * FROM groups",
            "SELECT a._row, b.* FROM data a JOIN data2 b ON a.id=b.id WHERE a.id IN (1,2)",
        ] {
            checked(sql, 2).unwrap();
        }
        for sql in [
            "COPY data TO '/tmp/out'",
            "ATTACH 'a.db'",
            "LOAD httpfs",
            "INSTALL httpfs",
            "PRAGMA version",
            "SELECT * FROM data; DELETE FROM data",
            "SELECT * INTO other FROM data",
            "SELECT * FROM data2",
            "SELECT * FROM 'x.parquet'",
            "SELECT * FROM read_csv('x')",
            "SELECT * FROM main.data",
            "SELECT * FROM (SELECT * FROM duckdb_tables()) a",
            "SELECT * FROM data WHERE EXISTS (SELECT * FROM read_parquet('https://example.com'))",
            "SELECT current_setting('home_directory')",
            "SELECT getenv('PATH')",
            "SELECT * FROM query('SELECT 1')",
            "SELECT * FROM data UNION TABLE pg_tables",
            "WITH x AS (SELECT * FROM information_schema.tables) SELECT * FROM x",
        ] {
            assert!(checked(sql, 1).is_err(), "{sql}");
        }
    }
}
