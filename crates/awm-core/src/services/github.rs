//! Port of `packages/server/src/services/github.ts` (issue import / export, unlink; CONTRACT "GitHub integration").
//! Network first, outside any transaction; then one `ctx.mutate`. The GitHub client is `awm-integrations::github`;
//! the service reaches it through the [`IssueSource`] seam (as pr_status / pr_key_sync / commit_meta do through
//! theirs), passed per call.

use awm_db::BoxFut;
use awm_shared::model_d::GithubStatus;

use super::commit_meta::GhError;

/// An issue as AWM uses it (pull requests are filtered out by `list_issues`, rejected by `get_issue`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GhIssue {
    pub number: i64,
    pub title: String,
    pub body: Option<String>,
    /// `open` | `closed`.
    pub state: String,
    pub labels: Vec<String>,
    /// Issue page (`html_url`).
    pub url: String,
    pub updated_at: String,
    /// `owner/repo` as GitHub spells it (from `html_url`), else the requested repo.
    pub repo: String,
}

#[derive(Debug, Clone)]
pub struct ListIssuesOptions {
    /// `open` | `closed` | `all`.
    pub state: String,
    /// All must match.
    pub labels: Vec<String>,
    pub limit: u32,
}

/// The issue calls of the service (`listIssues`, `getIssue`, `createIssue`, `status` of the client).
pub trait IssueSource: Send + Sync {
    fn github_status(&self) -> BoxFut<'_, GithubStatus>;
    fn list_issues<'a>(
        &'a self,
        repo: &'a str,
        opts: ListIssuesOptions,
    ) -> BoxFut<'a, Result<Vec<GhIssue>, GhError>>;
    fn get_issue<'a>(&'a self, repo: &'a str, number: i64) -> BoxFut<'a, Result<GhIssue, GhError>>;
    fn create_issue<'a>(
        &'a self,
        repo: &'a str,
        title: &'a str,
        body: &'a str,
    ) -> BoxFut<'a, Result<GhIssue, GhError>>;
}
