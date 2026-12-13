import { definePlugin } from "@oxlint/plugins";

import noBrowserDialogs from "./no-browser-dialogs.ts";
import noEmDashCopy from "./no-em-dash-copy.ts";
import noFetchOutsideDataLayer from "./no-fetch-outside-data-layer.ts";
import noLowValueComments from "./no-low-value-comments.ts";
import noPlanRefsInTestTitles from "./no-plan-refs-in-test-titles.ts";
import noPollingLoopInTests from "./no-polling-loop-in-tests.ts";
import noRawErrorToClient from "./no-raw-error-to-client.ts";
import noRawResizeObserver from "./no-raw-resize-observer.ts";
import noSleepInTests from "./no-sleep-in-tests.ts";
import noSourceKindCheck from "./no-source-kind-check.ts";
import noTestTimeoutOrRetry from "./no-test-timeout-or-retry.ts";
import requireDisableReason from "./require-disable-reason.ts";
import requireRawSqlReason from "./require-raw-sql-reason.ts";
import requireSkipReason from "./require-skip-reason.ts";

export default definePlugin({
  meta: { name: "querycast" },
  rules: {
    "no-browser-dialogs": noBrowserDialogs,
    "no-em-dash-copy": noEmDashCopy,
    "no-fetch-outside-data-layer": noFetchOutsideDataLayer,
    "no-low-value-comments": noLowValueComments,
    "no-plan-refs-in-test-titles": noPlanRefsInTestTitles,
    "no-polling-loop-in-tests": noPollingLoopInTests,
    "no-raw-error-to-client": noRawErrorToClient,
    "no-raw-resize-observer": noRawResizeObserver,
    "no-sleep-in-tests": noSleepInTests,
    "no-source-kind-check": noSourceKindCheck,
    "no-test-timeout-or-retry": noTestTimeoutOrRetry,
    "require-disable-reason": requireDisableReason,
    "require-raw-sql-reason": requireRawSqlReason,
    "require-skip-reason": requireSkipReason,
  },
});
