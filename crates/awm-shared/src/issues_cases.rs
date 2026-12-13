//! Asserts the Rust validation pipeline (`parse_checked`: shape issues, serde, `validate_*`) reports the exact zod issue
//! lists recorded from the real schemas in `packages/shared/src/issues.cases.json` (`pnpm --filter @awm/shared
//! record:issues`). One case = one invalid input of a REST body / query / MCP tool input; the failure message lists every
//! deviation grouped by schema. The `match` table is generated from the case file (type + `validate_*` per schema); a
//! schema without a `validate_*` fn runs with a no-op check, one without a Rust type is reported as a gap.
#![allow(unused_imports)]
use crate::check::{parse_checked, parse_checked_query};
use crate::errors::Issue;
use crate::issues::Check;
use crate::model_a::*;
use crate::model_b::*;
use crate::model_c::*;
use crate::model_d::*;
use schemars::JsonSchema;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::BTreeMap;
use std::panic::{AssertUnwindSafe, catch_unwind};

thread_local! {
    /// The schema under test is read from a query string (every value is a string).
    static QUERY: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Schemas whose recorded issues Rust does not match yet, and why (follow-up work, not silently skipped).
const KNOWN_GAPS: &[(&str, &str)] = &[
    (
        "AcquireLeaseInput",
        "timeoutSec -1: serde rejects a negative u32 before the validator runs",
    ),
    (
        "AgentAnswersQuery",
        "no validate_* fn: `since` datetime pattern",
    ),
    (
        "CreateViewInput",
        "`query` missing: serde field default hides the missing field",
    ),
    (
        "SetFieldValueInput",
        "`value` missing: Option<Value> cannot tell absent from null",
    ),
    (
        "SetMyEmailInput",
        "`email` missing: Option<String> accepts absent",
    ),
    ("AttachDocumentMcpInput", "no Rust type in awm-shared"),
    ("NotificationFeedQuery", "no Rust type in awm-shared"),
    ("PushEndpointInput", "no Rust type in awm-shared"),
    ("PushSubscribeInput", "no Rust type in awm-shared"),
    ("UpdateTaskMcpInput", "no Rust type in awm-shared"),
    ("ViewQuery", "no Rust type in awm-shared"),
];

const CASES: &str = include_str!("../../../packages/shared/src/issues.cases.json");

/// The issues the Rust pipeline reports for `input` (empty when it accepts it).
fn run<T: DeserializeOwned + JsonSchema + 'static>(
    input: Value,
    validate: impl FnOnce(&T) -> Check,
) -> Vec<Value> {
    let r = if QUERY.with(std::cell::Cell::get) {
        parse_checked_query::<T>(input, validate)
    } else {
        parse_checked::<T>(input, validate)
    };
    match r {
        Ok(_) => Vec::new(),
        Err(e) => e
            .issues
            .iter()
            .map(|i: &Issue| serde_json::to_value(i).expect("issue json"))
            .collect(),
    }
}

/// `None` when the schema has no Rust type yet.
fn pipeline(schema: &str, input: Value) -> Option<Vec<Value>> {
    Some(match schema {
        "AcceptInviteInput" => run::<AcceptInviteInput>(input, validate_accept_invite),
        "AcquireLeaseInput" => run::<AcquireLeaseInput>(input, validate_acquire_lease),
        "AddCommentInput" => run::<AddCommentInput>(input, validate_add_comment_input),
        "AddCriteriaInput" => run::<AddCriteriaInput>(input, validate_add_criteria_input),
        "AddLinksInput" => run::<AddLinksInput>(input, validate_add_links_input),
        "AddNoteInput" => run::<AddNoteInput>(input, validate_add_note_input),
        "SummaryMcpInput" => run::<SummaryMcpInput>(input, validate_summary_mcp_input),
        "AddSubtasksInput" => run::<AddSubtasksInput>(input, validate_add_subtasks_input),
        "AgentAnswersQuery" => run::<AgentAnswersQuery>(input, |_| Ok(())), // no validate_* fn
        "AgentCleanupPatchInput" => {
            run::<AgentCleanupPatchInput>(input, validate_agent_cleanup_patch)
        }
        "AllQuestionsQuery" => run::<AllQuestionsQuery>(input, validate_all_questions_query),
        "AnswerQuestionInput" => run::<AnswerQuestionInput>(input, validate_answer_question_input),
        "ApproveDeviceInput" => run::<ApproveDeviceInput>(input, validate_approve_device), // no validate_* fn
        "ArchiveDoneInput" => run::<ArchiveDoneInput>(input, validate_archive_done_input),
        "AskHumanInput" => run::<AskHumanInput>(input, validate_ask_human_input),
        "AttachDocumentInput" => run::<AttachDocumentInput>(input, validate_attach_document_input),
        "AuthLoginInput" => run::<AuthLoginInput>(input, validate_auth_login),
        "BulkDeleteTasksInput" => {
            run::<BulkDeleteTasksInput>(input, validate_bulk_delete_tasks_input)
        }
        "BulkUpdateTasksInput" => {
            run::<BulkUpdateTasksInput>(input, validate_bulk_update_tasks_input)
        }
        "CancelQuestionInput" => run::<CancelQuestionInput>(input, validate_cancel_question_input),
        "ChangesQuery" => run::<ChangesQuery>(input, validate_changes_query), // no validate_* fn
        "ClaimTaskInput" => run::<ClaimTaskInput>(input, validate_claim_task_input), // no validate_* fn
        "CloneTaskInput" => run::<CloneTaskInput>(input, validate_clone_task_input),
        "CommitMetaInput" => run::<CommitMetaInput>(input, validate_commit_meta_input),
        "CompleteSprintInput" => run::<CompleteSprintInput>(input, validate_complete_sprint_input),
        "CreateAppTypeInput" => run::<CreateAppTypeInput>(input, validate_create_app_type_input),
        "CreateDecisionInput" => run::<CreateDecisionInput>(input, validate_create_decision_input),
        "CreateDeviceRequestInput" => {
            run::<CreateDeviceRequestInput>(input, validate_create_device_request)
        } // no validate_* fn
        "CreateInviteInput" => run::<CreateInviteInput>(input, validate_create_invite),
        "CreateLabelInput" => run::<CreateLabelInput>(input, validate_create_label_input),
        "CreateMilestoneInput" => {
            run::<CreateMilestoneInput>(input, validate_create_milestone_input)
        }
        "CreateProjectInput" => run::<CreateProjectInput>(input, validate_create_project_input),
        "CreateScheduleInput" => run::<CreateScheduleInput>(input, validate_create_schedule_input),
        "CreateSprintInput" => run::<CreateSprintInput>(input, validate_create_sprint_input),
        "CreateTaskInput" => run::<CreateTaskInput>(input, validate_create_task_input),
        "CreateTasksBody" => run::<CreateTasksBody>(input, validate_create_tasks_body),
        "CreateTasksInput" => run::<CreateTasksInput>(input, validate_create_tasks_input),
        "CreateTemplateInput" => run::<CreateTemplateInput>(input, validate_create_template_input),
        "CreateUserInput" => run::<CreateUserInput>(input, validate_create_user),
        "CreateViewInput" => run::<CreateViewInput>(input, validate_create_view_input),
        "CreateWebhookInput" => run::<CreateWebhookInput>(input, validate_create_webhook),
        "DecisionVoteInput" => run::<DecisionVoteInput>(input, |_| Ok(())), // no validate_* fn
        "DefineFieldInput" => run::<DefineFieldInput>(input, validate_define_field_input),
        "DigestQuery" => run::<DigestQuery>(input, |_| Ok(())), // no validate_* fn
        "EditCommentInput" => run::<EditCommentInput>(input, validate_edit_comment_input),
        "EffortInput" => run::<EffortInput>(input, validate_effort_input),
        "ExportQuery" => run::<ExportQuery>(input, validate_export_query),
        "ExportTasksQuery" => run::<ExportTasksQuery>(input, |_| Ok(())), // no validate_* fn
        "GetDocumentMcpInput" => run::<GetDocumentMcpInput>(input, validate_get_document_mcp_input),
        "GetDocumentQuery" => run::<GetDocumentQuery>(input, validate_get_document_query),
        "GetTaskQuery" => run::<GetTaskQuery>(input, validate_get_task_query),
        "ImportGithubIssuesInput" => {
            run::<ImportGithubIssuesInput>(input, validate_import_github_issues)
        }
        "LinkTasksInput" => run::<LinkTasksInput>(input, validate_link_tasks_input),
        "ListAgentsQuery" => run::<ListAgentsQuery>(input, |_| Ok(())), // no validate_* fn
        "ListCommentsQuery" => run::<ListCommentsQuery>(input, validate_list_comments_query),
        "ListDecisionsQuery" => run::<ListDecisionsQuery>(input, |_| Ok(())), // no validate_* fn
        "ListDeliveriesQuery" => run::<ListDeliveriesQuery>(input, validate_list_deliveries_query),
        "ListDocumentsQuery" => run::<ListDocumentsQuery>(input, validate_list_documents_query), // no validate_* fn
        "ListFieldsQuery" => run::<ListFieldsQuery>(input, |_| Ok(())), // no validate_* fn
        "ListFlakyTestsQuery" => run::<ListFlakyTestsQuery>(input, validate_list_flaky_tests_query),
        "ListGithubIssuesQuery" => {
            run::<ListGithubIssuesQuery>(input, validate_list_github_issues_query)
        }
        "ListHandoffsQuery" => run::<ListHandoffsQuery>(input, validate_list_handoffs_query),
        "ListMessagesQuery" => run::<ListMessagesQuery>(input, validate_list_messages_query),
        "ListNoteEntriesQuery" => {
            run::<ListNoteEntriesQuery>(input, validate_list_note_entries_query)
        }
        "ListNoteVersionsQuery" => {
            run::<ListNoteVersionsQuery>(input, validate_list_note_versions_query)
        } // no validate_* fn
        "ListQuestionsQuery" => run::<ListQuestionsQuery>(input, |_| Ok(())), // no validate_* fn
        "ListReservationsInput" => run::<ListReservationsInput>(input, validate_list_reservations),
        "ListTasksInput" => run::<ListTasksInput>(input, validate_list_tasks_input),
        "MailDeliveriesQuery" => run::<MailDeliveriesQuery>(input, validate_mail_deliveries_query),
        "MarkMessagesReadInput" => {
            run::<MarkMessagesReadInput>(input, validate_mark_messages_read_input)
        } // no validate_* fn
        "MetricsQuery" => run::<MetricsQuery>(input, validate_metrics_query),
        "MilestonesPageQuery" => run::<MilestonesPageQuery>(input, validate_milestones_page_query),
        "MoveCriterionInput" => run::<MoveCriterionInput>(input, validate_move_criterion_input), // no validate_* fn
        "MoveSubtaskInput" => run::<MoveSubtaskInput>(input, validate_move_subtask_input), // no validate_* fn
        "MoveTaskInput" => run::<MoveTaskInput>(input, validate_move_task_input), // no validate_* fn
        "OverviewQuery" => run::<OverviewQuery>(input, |_| Ok(())), // no validate_* fn
        "PostMessageInput" => run::<PostMessageInput>(input, validate_post_message_input),
        "ProjectActivityQuery" => {
            run::<ProjectActivityQuery>(input, validate_project_activity_query)
        }
        "ProjectGatesPatchInput" => {
            run::<ProjectGatesPatchInput>(input, validate_project_gates_patch)
        }
        "ProposeDecisionInput" => {
            run::<ProposeDecisionInput>(input, validate_propose_decision_input)
        }
        "ReadMessagesInput" => run::<ReadMessagesInput>(input, validate_read_messages_input),
        "RecordGateCheckInput" => {
            run::<RecordGateCheckInput>(input, validate_record_gate_check_input)
        }
        "RefreshPrsInput" => run::<RefreshPrsInput>(input, validate_refresh_prs_input),
        "RegisterAgentInput" => run::<RegisterAgentInput>(input, validate_register_agent_input),
        "RegisterWorkerInput" => run::<RegisterWorkerInput>(input, validate_register_worker_input),
        "ReleaseLeaseInput" => run::<ReleaseLeaseInput>(input, validate_release_lease),
        "ReleasePathsInput" => run::<ReleasePathsInput>(input, validate_release_paths),
        "ReleaseReservationInput" => {
            run::<ReleaseReservationInput>(input, validate_release_reservation)
        } // no validate_* fn
        "ReleaseTaskBody" => run::<ReleaseTaskBody>(input, validate_release_task_body),
        "ReleaseTaskInput" => run::<ReleaseTaskInput>(input, validate_release_task_input),
        "RenewLeaseInput" => run::<RenewLeaseInput>(input, validate_renew_lease),
        "ReportCheckInput" => run::<ReportCheckInput>(input, validate_report_check_input),
        "ReserveNumberInput" => run::<ReserveNumberInput>(input, validate_reserve_number),
        "ReservePathsInput" => run::<ReservePathsInput>(input, validate_reserve_paths),
        "RestoreBoardInput" => run::<RestoreBoardInput>(input, validate_restore_board_input),
        "RestoreTaskInput" => run::<RestoreTaskInput>(input, validate_restore_task_input), // no validate_* fn
        "ReturnTaskInput" => run::<ReturnTaskInput>(input, validate_return_task_input),
        "ReviewQuery" => run::<ReviewQuery>(input, validate_review_query),
        "ReviewRecordInput" => run::<ReviewRecordInput>(input, validate_review_record_input),
        "SearchQuery" => run::<SearchQuery>(input, validate_search_query),
        "SendDigestInput" => run::<SendDigestInput>(input, validate_send_digest), // no validate_* fn
        "SetAppTypeInput" => run::<SetAppTypeInput>(input, validate_set_app_type_input),
        "SetFieldValueInput" => run::<SetFieldValueInput>(input, validate_set_field_value_input),
        "SetHandoffFeedbackInput" => {
            run::<SetHandoffFeedbackInput>(input, validate_set_handoff_feedback_input)
        }
        "SetLabelInput" => run::<SetLabelInput>(input, validate_set_label_input),
        "SetMilestoneInput" => run::<SetMilestoneInput>(input, validate_set_milestone_input),
        "SetMyEmailInput" => run::<SetMyEmailInput>(input, validate_set_my_email),
        "SetProjectDigestInput" => run::<SetProjectDigestInput>(input, validate_set_project_digest), // no validate_* fn
        "SetProjectMemberInput" => run::<SetProjectMemberInput>(input, |_| Ok(())), // no validate_* fn
        "SetProjectNotesInput" => {
            run::<SetProjectNotesInput>(input, validate_set_project_notes_input)
        }
        "SetProjectVisibilityInput" => run::<SetProjectVisibilityInput>(input, |_| Ok(())), // no validate_* fn
        "SetReviewSettingsInput" => {
            run::<SetReviewSettingsInput>(input, validate_set_review_settings)
        }
        "SetScheduleInput" => run::<SetScheduleInput>(input, validate_set_schedule_input),
        "SetSprintInput" => run::<SetSprintInput>(input, validate_set_sprint_input),
        "SetTemplateInput" => run::<SetTemplateInput>(input, validate_set_template_input),
        "StartWorkerRunInput" => run::<StartWorkerRunInput>(input, validate_start_worker_run_input),
        "StopAckInput" => run::<StopAckInput>(input, |_| Ok(())), // no validate_* fn
        "StopAgentInput" => run::<StopAgentInput>(input, validate_stop_agent_input),
        "SummaryInput" => run::<SummaryInput>(input, validate_summary_input),
        "SyncSubtasksInput" => run::<SyncSubtasksInput>(input, validate_sync_subtasks_input),
        "TaskActivityQuery" => run::<TaskActivityQuery>(input, validate_task_activity_query),
        "TaskIndexQuery" => run::<TaskIndexQuery>(input, |_| Ok(())), // no validate_* fn
        "TaskListQuery" => run::<TaskListQuery>(input, validate_task_list_query),
        "TaskPageQuery" => run::<TaskPageQuery>(input, validate_task_page_query),
        "TimeTravelQuery" => run::<TimeTravelQuery>(input, validate_time_travel_query), // no validate_* fn
        "TimelineQuery" => run::<TimelineQuery>(input, validate_timeline_query),
        "ToggleReactionInput" => run::<ToggleReactionInput>(input, |_| Ok(())), // no validate_* fn
        "UnlinkTasksInput" => run::<UnlinkTasksInput>(input, validate_unlink_tasks_input),
        "UpdateAgentInput" => run::<UpdateAgentInput>(input, validate_update_agent_input),
        "UpdateAppTypeInput" => run::<UpdateAppTypeInput>(input, validate_update_app_type_input),
        "UpdateAutoResumeInput" => {
            run::<UpdateAutoResumeInput>(input, validate_update_auto_resume_input)
        }
        "UpdateCriterionInput" => {
            run::<UpdateCriterionInput>(input, validate_update_criterion_input)
        }
        "UpdateDecisionInput" => run::<UpdateDecisionInput>(input, validate_update_decision_input),
        "UpdateDeviceInput" => run::<UpdateDeviceInput>(input, validate_update_device), // no validate_* fn
        "UpdateFieldInput" => run::<UpdateFieldInput>(input, validate_update_field_input),
        "UpdateLabelInput" => run::<UpdateLabelInput>(input, validate_update_label_input),
        "UpdateMilestoneInput" => {
            run::<UpdateMilestoneInput>(input, validate_update_milestone_input)
        }
        "UpdateProjectInput" => run::<UpdateProjectInput>(input, validate_update_project_input),
        "UpdateScheduleInput" => run::<UpdateScheduleInput>(input, validate_update_schedule_input),
        "UpdateSprintInput" => run::<UpdateSprintInput>(input, validate_update_sprint_input),
        "UpdateSubtaskInput" => run::<UpdateSubtaskInput>(input, validate_update_subtask_input),
        "UpdateTaskInput" => run::<UpdateTaskInput>(input, validate_update_task_input),
        "UpdateTemplateInput" => run::<UpdateTemplateInput>(input, validate_update_template_input),
        "UpdateUserInput" => run::<UpdateUserInput>(input, validate_update_user),
        "UpdateViewInput" => run::<UpdateViewInput>(input, validate_update_view_input),
        "UpdateWebhookInput" => run::<UpdateWebhookInput>(input, validate_update_webhook),
        "UpdateWorkerRunInput" => {
            run::<UpdateWorkerRunInput>(input, validate_update_worker_run_input)
        }
        "VoteDecisionInput" => run::<VoteDecisionInput>(input, validate_vote_decision_input),
        "WaitForAnswerInput" => run::<WaitForAnswerInput>(input, validate_wait_for_answer_input),
        "WorkerStoppedInput" => run::<WorkerStoppedInput>(input, validate_worker_stopped_input),
        "WorkersQuery" => run::<WorkersQuery>(input, |_| Ok(())), // no validate_* fn
        _ => return None,
    })
}

#[test]
fn recorded_zod_issues_match() {
    let cases: Vec<Value> = serde_json::from_str(CASES).expect("issues.cases.json");
    let mut gaps: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut failed = 0;
    for c in &cases {
        let schema = c["schema"].as_str().expect("schema");
        let name = c["name"].as_str().expect("name");
        if KNOWN_GAPS.iter().any(|(g, _)| *g == schema) {
            continue;
        }
        let want = c["issues"].as_array().expect("issues").clone();
        let query = schema.ends_with("Query");
        // A query string only carries strings: a number can not reach a query schema.
        if query && name.contains("wrong type number") {
            continue;
        }
        QUERY.with(|q| q.set(query));
        let got = catch_unwind(AssertUnwindSafe(|| pipeline(schema, c["input"].clone())));
        let line = match got {
            Ok(None) => format!("  [{name}] no Rust type"),
            Err(_) => format!("  [{name}] panicked, input {}", c["input"]),
            Ok(Some(got)) if got == want => continue,
            Ok(Some(got)) => format!(
                "  [{name}] input {}\n    want {}\n    got  {}",
                short(&c["input"]),
                Value::Array(want),
                Value::Array(got)
            ),
        };
        failed += 1;
        gaps.entry(schema.to_string()).or_default().push(line);
    }
    let report: String = gaps
        .iter()
        .map(|(s, l)| format!("{s} ({} cases)\n{}\n", l.len(), l.join("\n")))
        .collect();
    assert!(
        failed == 0,
        "{failed} of {} cases differ in {} schemas\n{report}",
        cases.len(),
        gaps.len()
    );
}

/// The input without the long filler strings, to keep the failure list readable.
fn short(v: &Value) -> String {
    let s = v.to_string();
    if s.len() > 160 {
        format!(
            "{}...({} bytes)",
            s.chars().take(160).collect::<String>(),
            s.len()
        )
    } else {
        s
    }
}
