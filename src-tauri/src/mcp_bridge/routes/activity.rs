//! GET /mcp/activity?since=&limit=

use axum::extract::State;
use axum::http::HeaderMap;
use axum::Json;
use serde::Deserialize;

use crate::mcp_bridge::BridgeCtx;
use crate::mcp_bridge::respond::{client_name, Qs};
use crate::services::{policy, ActivityEntry};

#[derive(Debug, Default, Deserialize)]
pub(crate) struct ActivityParams {
    /// Return only entries with `id > since`. Omit for everything retained.
    since: Option<u64>,
    /// Cap the result at the newest `limit` entries.
    limit: Option<usize>,
}

/// The shared activity feed: every state-changing action, whether the user
/// performed it in the UI or an agent performed it here.
///
/// The agent-facing half of the `get_activity` command — same journal, same
/// `ActivityEntry` shape, so an agent and the UI genuinely see one feed rather
/// than two views that can disagree. Reads are never journaled, so polling this
/// route does not pollute it.
///
/// Summaries carry bookmark labels and analysis titles, so they are redacted
/// like those are.
pub(crate) async fn h_activity(
    State(ctx): State<BridgeCtx>,
    Qs(params): Qs<ActivityParams>,
    headers: HeaderMap,
) -> Json<Vec<ActivityEntry>> {
    let svc = ctx.svc(client_name(&headers));
    let mut entries = ctx.state.activity.list(params.limit, params.since);
    for entry in &mut entries {
        policy::redact_prose_for_agent(&svc, entry.session_id.as_slice(), [&mut entry.summary]);
    }
    Json(entries)
}
