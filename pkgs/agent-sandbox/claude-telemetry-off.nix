# DISABLE_TELEMETRY also stops feature-flag fetching, which Remote Control needs.
# CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC stays unset because it removes the Artifact tool.
{
  CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY = "1";
  DISABLE_ERROR_REPORTING = "1";
  DISABLE_FEEDBACK_COMMAND = "1";
  DISABLE_TELEMETRY = "1";
}
