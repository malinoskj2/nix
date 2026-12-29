use std::collections::BTreeMap;

use serde_json::value::RawValue;
use serde_json::{Map, Value, json};

pub(crate) type Fields = Map<String, Value>;
pub(crate) type Outcome<'a> = Result<&'a RawValue, &'a RawValue>;

/// The ID of the stand-in's own initialize request to the server.
pub(crate) const INITIALIZE_ID: &str = "mcp-lazy-initialize";

#[derive(Debug, Clone, Copy)]
pub(crate) struct Fault {
    code: i32,
    text: &'static str,
}

impl Fault {
    const fn new(code: i32, text: &'static str) -> Self {
        Self { code, text }
    }
}

pub(crate) const PARSE_ERROR: Fault = Fault::new(-32700, "Parse error");
pub(crate) const INVALID_REQUEST: Fault = Fault::new(-32600, "Invalid request");
pub(crate) const UNINITIALIZED: Fault = Fault::new(-32600, "Initialize before calling the server.");
pub(crate) const DUPLICATE_ID: Fault = Fault::new(-32600, "Duplicate request ID.");
pub(crate) const UNKNOWN_METHOD: Fault = Fault::new(-32601, "Method not found");
pub(crate) const UNREADABLE_CATALOG: Fault = Fault::new(-32603, "Cannot read the catalog.");
pub(crate) const NOT_STARTED: Fault = Fault::new(-32000, "Server did not initialize.");
pub(crate) const BUSY: Fault = Fault::new(-32000, "Too many pending messages.");
pub(crate) const NOT_LISTED: Fault = Fault::new(
    -32000,
    "Server did not say what it offers. Its log has the reason.",
);
pub(crate) const OUTCOME_UNKNOWN: Fault =
    Fault::new(-32000, "Server exited before replying. Outcome unknown.");

#[derive(Debug)]
pub(crate) enum Message<'a> {
    Request {
        id: Value,
        method: String,
        params: Option<&'a RawValue>,
    },
    Notification {
        method: String,
        params: Option<&'a RawValue>,
    },
    Reply {
        id: Value,
        outcome: Outcome<'a>,
    },
    Invalid(Fault),
}

impl<'a> Message<'a> {
    pub(crate) fn parse(line: &'a [u8]) -> Self {
        let Ok(fields) = serde_json::from_slice::<BTreeMap<String, &'a RawValue>>(line) else {
            return Self::Invalid(PARSE_ERROR);
        };
        let id = fields
            .get("id")
            .and_then(|id| serde_json::from_str::<Value>(id.get()).ok());
        let method = fields
            .get("method")
            .and_then(|method| serde_json::from_str::<String>(method.get()).ok());
        let params = fields.get("params").copied();
        let result = fields.get("result").copied();
        let error = fields
            .get("error")
            .copied()
            .filter(|error| error.get() != "null");

        match (method, id) {
            (Some(method), Some(id)) => Self::Request { id, method, params },
            (Some(method), None) => Self::Notification { method, params },
            (None, Some(id)) => match (error, result) {
                (Some(error), _) => Self::Reply {
                    id,
                    outcome: Err(error),
                },
                (None, Some(result)) => Self::Reply {
                    id,
                    outcome: Ok(result),
                },
                (None, None) => Self::Invalid(INVALID_REQUEST),
            },
            (None, None) => Self::Invalid(INVALID_REQUEST),
        }
    }
}

pub(crate) fn reply_to<'a>(line: &'a [u8], expected: &str) -> Option<Outcome<'a>> {
    if let Message::Reply { id, outcome } = Message::parse(line)
        && id == expected
    {
        Some(outcome)
    } else {
        None
    }
}

pub(crate) fn is_unknown_method(error: &RawValue) -> bool {
    fields(Some(error)).get("code").and_then(Value::as_i64) == Some(UNKNOWN_METHOD.code.into())
}

pub(crate) fn fields(raw: Option<&RawValue>) -> Fields {
    raw.and_then(|raw| serde_json::from_str(raw.get()).ok())
        .unwrap_or_default()
}

pub(crate) fn request(id: &str, method: &str, params: &Fields) -> Vec<u8> {
    line(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
}

pub(crate) fn notification(method: &str) -> Vec<u8> {
    line(&json!({ "jsonrpc": "2.0", "method": method }))
}

pub(crate) fn response(id: &Value, result: &Fields) -> Vec<u8> {
    line(&json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

pub(crate) fn rejection(id: &Value, fault: Fault) -> Vec<u8> {
    line(&json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": fault.code, "message": fault.text },
    }))
}

fn line(message: &Value) -> Vec<u8> {
    let mut line = message.to_string().into_bytes();
    line.push(b'\n');
    line
}
