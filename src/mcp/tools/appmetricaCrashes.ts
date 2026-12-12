import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
    crashingStack,
    filterCrashes,
    summarizeGroups,
    waitForCrashExport,
} from '../../api/appmetricaCrashLogs.js'
import { resolveAppId, type ToolContext } from '../context.js'
import { appmetricaErrorResult, toToolResult } from '../format.js'

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD')

export const appmetricaCrashSamplesInputShape = {
    appId: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
            'AppMetrica application id. Optional if YANDEX_APPMETRICA_APP_ID is configured.',
        ),
    date1: isoDate.describe('First day (YYYY-MM-DD, app timezone).'),
    date2: isoDate
        .optional()
        .describe('Last day (YYYY-MM-DD). Defaults to date1.'),
    crashGroupId: z
        .string()
        .optional()
        .describe(
            'Exact Logs API crash_group_id (from a previous call’s groups).',
        ),
    match: z
        .string()
        .optional()
        .describe(
            'Case-insensitive substring of the crash name or stack, e.g. an exception class ' +
                '("ForegroundServiceDidNotStartInTimeException") or a source location ("Preconditions.java:904").',
        ),
    appVersion: z
        .string()
        .optional()
        .describe('Exact app version name, e.g. "4.13.0".'),
    appBuild: z.string().optional().describe('Exact app build number.'),
    os: z.enum(['android', 'ios']).optional(),
    limit: z
        .number()
        .int()
        .positive()
        .max(10)
        .optional()
        .describe(
            'Crash reports to return with their stacks. Default 3, max 10.',
        ),
    maxStackLines: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe(
            'Lines of the crashing thread to keep per report. Default 40.',
        ),
    waitSeconds: z
        .number()
        .int()
        .min(0)
        .max(120)
        .optional()
        .describe(
            'How long to wait for the export to be prepared. Default 90.',
        ),
}

export function registerAppmetricaCrashSamples(
    server: McpServer,
    ctx: ToolContext,
): void {
    server.registerTool(
        'appmetrica_crash_samples',
        {
            title: 'AppMetrica crash samples with stacks',
            description:
                'Individual AppMetrica crash reports with their stack traces, from the Logs API ' +
                '(/logs/v1/export/crashes.json) — what appmetrica_run_report cannot show: the exception message ' +
                '(e.g. which service missed its foreground deadline), the crashing thread’s frames and the exact ' +
                'build number. Returns per-group counts for the filtered rows and up to `limit` samples. ' +
                'Filter by crashGroupId, a match substring, version, build and os. The export is prepared ' +
                'asynchronously: with status "pending", call again a little later. No device identifiers. Read-only.',
            inputSchema: appmetricaCrashSamplesInputShape,
            annotations: {
                title: 'AppMetrica crash samples with stacks',
                readOnlyHint: true,
                openWorldHint: true,
            },
        },
        async args => {
            try {
                const appId = resolveAppId(args.appId, ctx.config)
                const exported = await waitForCrashExport(
                    ctx.appmetricaClient,
                    {
                        appId,
                        dateSince: args.date1,
                        dateUntil: args.date2 ?? args.date1,
                    },
                    {
                        maxWaitMs: (args.waitSeconds ?? 90) * 1000,
                        pollMs: 10_000,
                    },
                )
                if (exported.status === 'pending') {
                    return toToolResult({
                        status: 'pending',
                        note: 'AppMetrica is still preparing the export. Call again in about 30 seconds with the same arguments.',
                    })
                }
                const matching = filterCrashes(exported.rows, {
                    crashGroupId: args.crashGroupId,
                    match: args.match,
                    appVersion: args.appVersion,
                    appBuild: args.appBuild,
                    os: args.os,
                })
                const maxLines = args.maxStackLines ?? 40
                return toToolResult({
                    status: 'ready',
                    totalCrashes: exported.rows.length,
                    matchingCrashes: matching.length,
                    groups: summarizeGroups(matching).slice(0, 20),
                    samples: matching.slice(0, args.limit ?? 3).map(row => ({
                        crash_id: row.crash_id,
                        crash_group_id: row.crash_group_id,
                        crash_name: row.crash_name ?? null,
                        crash_datetime: row.crash_datetime ?? null,
                        app_version_name: row.app_version_name ?? null,
                        app_build_number: row.app_build_number ?? null,
                        os:
                            [row.os_name, row.os_version]
                                .filter(Boolean)
                                .join(' ') || null,
                        device:
                            [row.device_manufacturer, row.device_model]
                                .filter(Boolean)
                                .join(' ') || null,
                        stack: crashingStack(row.crash, maxLines),
                    })),
                })
            } catch (err) {
                return appmetricaErrorResult(err)
            }
        },
    )
}
