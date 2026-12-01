//! Host-testable WASM shared surface (no wasm-bindgen).

use database::execution::engine::{
    Connection, Error, Result, SchemaVersion, Value,
    catalog::{self, ExecutionTypeKind},
    execution::Type,
};
use serde_json::{Value as JsonValue, json};

/// Tagged JSON key exposed to the browser host contract.
const HOST_TAGGED_JSON_KEY: &str = "$yydb";

/// Host-facing key of a timestamp's UTC microsecond count.
const HOST_UTC_MICROS_KEY: &str = "utcMicros";

/// Canonical wire key of a timestamp's UTC microsecond count.
const CANONICAL_UTC_MICROS_KEY: &str = "utc_micros";

/// Upstream diagnostic namespace produced by `database::types::Error::code`.
const UPSTREAM_CODE_PREFIX: &str = "database.";

/// Host-facing diagnostic namespace for the same errors.
const HOST_CODE_PREFIX: &str = "yydb.";

/// Rewrites the canonical tagged key to the `$yydb` spelling the browser host
/// contract requires. Only the key name changes.
pub(crate) fn retag_database_to_host(json: JsonValue) -> JsonValue {
    match json {
        JsonValue::Object(mut map) => {
            if let Some(tag) = map.remove(database::types::scalar::TAGGED_JSON_KEY) {
                map.insert(HOST_TAGGED_JSON_KEY.to_owned(), tag);
            }
            if let Some(micros) = map.remove(CANONICAL_UTC_MICROS_KEY) {
                map.insert(HOST_UTC_MICROS_KEY.to_owned(), micros);
            }
            JsonValue::Object(map)
        }
        other => other,
    }
}

/// Rewrites the upstream code namespace to the host contract spelling.
fn retag_error_code(mut json: JsonValue) -> JsonValue {
    if let Some(JsonValue::String(code)) = json.get_mut("code") {
        if let Some(tail) = code.strip_prefix(UPSTREAM_CODE_PREFIX) {
            *code = format!("{HOST_CODE_PREFIX}{tail}");
        }
    }
    json
}

/// Build the full diagnostic contract JSON object for any error branch.
///
/// All `*_json` WASM helpers embed this as the `"error"` field on failed
/// outcomes, so browser hosts receive `{ code, operation, retryable, message,
/// params? }` instead of a flattened display string.
fn err_diag(err: &Error) -> JsonValue {
    retag_error_code(err.to_json())
}

/// Diagnostic JSON text for host boundaries that throw instead of returning an
/// outcome envelope (constructors). Keeps the `yydb.` code spelling.
pub(crate) fn error_json_text(err: &Error) -> String {
    err_diag(err).to_string()
}

/// Outcome of validating a VOS schema document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SchemaCheck {
    /// Whether the document parsed and lowered into the execution slice.
    pub ok: bool,
    /// Number of table types in the lowered catalog.
    pub table_count: u32,
    /// Stable document fingerprint (BLAKE3 hex, first 16 chars).
    pub schema_fingerprint: String,
    /// Structured error when [`Self::ok`] is false.
    pub error: Option<String>,
}

/// Crate version (matches `database::execution::engine::version()` / workspace semver).
pub fn yydb_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

fn schema_fingerprint(document: &str) -> String {
    let hash = blake3::hash(document.as_bytes()).to_hex();
    hash[..16.min(hash.len())].to_string()
}

/// Resolve a VOS schema document into the execution catalog without opening a
/// connection. Boost exposes the contract resolver from `database.query` and
/// the catalog lowering from `database.execution`; this keeps both halves wired
/// together for the browser binding.
fn execution_catalog(source: &str) -> Result<catalog::ExecutionCatalog> {
    let contract = database::query::local::catalog::resolved_contract_from_document(source)
        .map_err(|error| Error::Schema { message: error.to_string() })?;
    catalog::execution_catalog_from_resolved_contract(&contract)
}

/// Parse and validate schema source (same semantics as `Connection::ensure_schema`).
pub fn check_schema_source(source: &str) -> SchemaCheck {
    match execution_catalog(source) {
        Ok(catalog) => {
            let table_count =
                u32::try_from(catalog.types.iter().filter(|entry| entry.kind == ExecutionTypeKind::Table).count())
                    .unwrap_or(u32::MAX);
            SchemaCheck { ok: true, table_count, schema_fingerprint: schema_fingerprint(source), error: None }
        }
        Err(err) => SchemaCheck { ok: false, table_count: 0, schema_fingerprint: String::new(), error: Some(err.to_string()) },
    }
}

/// Read-only schema introspection JSON.
pub fn introspect_schema_json(source: &str) -> String {
    match execution_catalog(source) {
        Ok(catalog) => {
            let tables = catalog
                .types
                .iter()
                .filter(|entry| entry.kind == ExecutionTypeKind::Table)
                .map(|entry| {
                    json!({
                        "name": entry.name,
                        "schemaId": entry.schema_id,
                        "fields": entry.fields.iter().map(|field| {
                            json!({
                                "name": field.name,
                                "fieldId": field.field_id,
                                "virtualField": field.virtual_field,
                                "type": execution_type_json(field.handle.ty()),
                            })
                        }).collect::<Vec<JsonValue>>(),
                        "uniqueConstraints": entry.unique_constraints.iter().map(|constraint| {
                            json!({
                                "name": constraint.name(),
                                "columns": constraint.columns(),
                                "nullsDistinct": constraint.nulls_distinct(),
                            })
                        }).collect::<Vec<JsonValue>>(),
                    })
                })
                .collect::<Vec<JsonValue>>();
            json!({
                "ok": true,
                "schemaFingerprint": schema_fingerprint(source),
                "tables": tables,
                "error": JsonValue::Null,
            })
            .to_string()
        }
        Err(err) => json!({
            "ok": false,
            "schemaFingerprint": "",
            "tables": [],
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

pub(crate) fn count_result_json(result: Result<u32>) -> String {
    match result {
        Ok(count) => json!({
            "ok": true,
            "count": count,
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "count": 0,
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

pub(crate) fn unit_result_json(result: Result<()>) -> String {
    match result {
        Ok(()) => json!({
            "ok": true,
            "rows": [],
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "rows": [],
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

pub(crate) fn kv_get_json(result: Result<Option<Vec<u8>>>) -> String {
    match result {
        Ok(Some(bytes)) => json!({
            "ok": true,
            "value": bytes,
            "error": JsonValue::Null,
        })
        .to_string(),
        Ok(None) => json!({
            "ok": true,
            "value": JsonValue::Null,
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "value": JsonValue::Null,
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

/// Build the same info text as the YY wire `Info` handler.
pub(crate) fn connection_info(conn: &Connection, path: Option<&str>) -> String {
    let path = path
        .map(str::to_owned)
        .or_else(|| conn.path().map(|entry| entry.display().to_string()))
        .unwrap_or_else(|| "<memory>".to_owned());
    let schema_line = match conn.schema() {
        Ok(Some(schema)) => format!("schema.version={}", schema.version),
        Ok(None) => "schema.version=".to_owned(),
        Err(_) => "schema.version=".to_owned(),
    };
    let records = conn.record_count().unwrap_or(0);
    format!("path={path}\n{schema_line}\nrecords={records}\njournal_mode={}\n", conn.journal_mode().as_str())
}

pub(crate) fn scalar_call_json(result: Result<Value>) -> String {
    match result {
        Ok(value) => match scalar_value_json(&value) {
            Ok(scalar) => json!({
                "ok": true,
                "value": scalar,
                "error": JsonValue::Null,
            })
            .to_string(),
            Err(err) => json!({
                "ok": false,
                "value": JsonValue::Null,
                "error": err_diag(&err),
            })
            .to_string(),
        },
        Err(err) => json!({
            "ok": false,
            "value": JsonValue::Null,
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

/// Serialize one execution type as the stable introspection descriptor.
fn execution_type_json(ty: Type) -> JsonValue {
    match ty {
        Type::Null => json!({ "kind": "null" }),
        Type::Bool => json!({ "kind": "bool" }),
        Type::I64 => json!({ "kind": "i64" }),
        Type::F64 => json!({ "kind": "f64" }),
        Type::Text => json!({ "kind": "text" }),
        Type::Bytes => json!({ "kind": "bytes" }),
        Type::File => json!({ "kind": "file" }),
        Type::Date => json!({ "kind": "date" }),
        Type::Time => json!({ "kind": "time", "unit": "nanosecond", "timezone": "none" }),
        Type::Timestamp => json!({ "kind": "timestamp", "unit": "microsecond", "timezone": "utc" }),
        Type::Uuid => json!({ "kind": "uuid" }),
        Type::List => json!({ "kind": "list" }),
        Type::Decimal { precision, scale } => json!({ "kind": "decimal", "precision": precision, "scale": scale }),
        Type::Vector { dimension } => json!({ "kind": "vector", "dimension": dimension }),
        Type::Record { schema_id, field_count } => {
            json!({ "kind": "record", "schemaId": schema_id, "fieldCount": field_count })
        }
    }
}

fn scalar_value_json(value: &Value) -> Result<JsonValue> {
    if let Some(tagged) = database::types::scalar::tagged_value_json(value) {
        return Ok(retag_database_to_host(tagged));
    }
    match value {
        Value::Null => Ok(JsonValue::Null),
        Value::Bool(value) => Ok(json!(value)),
        Value::I64(value) => Ok(json!(value)),
        Value::Text(value) => Ok(json!(value)),
        _ => Err(database::types::Error::Unsupported("scalar call value type is outside the supported scalar subset")),
    }
}

pub(crate) fn schema_get_json(result: Result<Option<SchemaVersion>>) -> String {
    match result {
        Ok(Some(schema)) => json!({
            "ok": true,
            "schema": {
                "version": schema.version,
                "document": schema.document,
            },
            "error": JsonValue::Null,
        })
        .to_string(),
        Ok(None) => json!({
            "ok": true,
            "schema": JsonValue::Null,
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "schema": JsonValue::Null,
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

pub(crate) fn scan_prefix_json(result: Result<Vec<(String, Vec<u8>)>>) -> String {
    match result {
        Ok(rows) => json!({
            "ok": true,
            "rows": rows.into_iter().map(|(k, v)| json!({ "key": k, "value": v })).collect::<Vec<JsonValue>>(),
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "rows": [],
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

pub(crate) fn compare_exchange_json(result: Result<bool>) -> String {
    match result {
        Ok(success) => json!({
            "ok": true,
            "success": success,
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "success": false,
            "error": err_diag(&err),
        })
        .to_string(),
    }
}

fn rows_json(rows: Vec<database::query::local::QueryRow>) -> Result<Vec<JsonValue>> {
    rows.into_iter()
        .map(|row| {
            let mut map = serde_json::Map::new();
            for (key, value) in row {
                map.insert(key, scalar_value_json(&value)?);
            }
            Ok(JsonValue::Object(map))
        })
        .collect()
}

pub(crate) fn query_rows_json(result: Result<Vec<database::query::local::QueryRow>>) -> String {
    let rows = result.and_then(rows_json);
    match rows {
        Ok(rows) => json!({
            "ok": true,
            "rows": rows,
            "error": JsonValue::Null,
        })
        .to_string(),
        Err(err) => json!({
            "ok": false,
            "rows": [],
            "error": err_diag(&err),
        })
        .to_string(),
    }
}
