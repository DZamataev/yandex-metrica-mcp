import type { YandexClient } from '@boxlab/yandex-mcp-core'
import { z } from 'zod'

/**
 * AppMetrica Logs API — individual crash reports with their full stack
 * (`/logs/v1/export/crashes.json`). The Reporting API only aggregates crash
 * groups; the stack, the exception message (for example which service missed
 * its foreground deadline) and the exact build number live here.
 *
 * The export is prepared asynchronously: the same GET answers 202 until the
 * file is ready, then 200 with the rows. Only crash and app fields are
 * requested — never device ids, IP addresses, advertising ids or profile ids.
 */

export const CRASH_LOG_FIELDS = [
    'crash_id',
    'crash_group_id',
    'crash_name',
    'crash_datetime',
    'app_version_name',
    'app_build_number',
    'os_name',
    'os_version',
    'device_manufacturer',
    'device_model',
    'crash',
] as const

const CrashRowSchema = z
    .object({
        crash_id: z.union([z.string(), z.number()]).transform(String),
        crash_group_id: z.union([z.string(), z.number()]).transform(String),
        crash_name: z.string().nullable().optional(),
        crash_datetime: z.string().nullable().optional(),
        app_version_name: z.string().nullable().optional(),
        app_build_number: z
            .union([z.string(), z.number()])
            .nullable()
            .optional(),
        os_name: z.string().nullable().optional(),
        os_version: z.string().nullable().optional(),
        device_manufacturer: z.string().nullable().optional(),
        device_model: z.string().nullable().optional(),
        crash: z.string().nullable().optional(),
    })
    .passthrough()
export type CrashRow = z.infer<typeof CrashRowSchema>

const CrashExportSchema = z.object({ data: z.array(CrashRowSchema) })

export type CrashExport =
    { status: 'ready'; rows: CrashRow[] } | { status: 'pending' }

/** One GET of the export: rows when ready, `pending` while it is prepared. */
export async function fetchCrashExport(
    client: YandexClient,
    params: { appId: number; dateSince: string; dateUntil: string },
): Promise<CrashExport> {
    let raw: unknown
    try {
        raw = await client.request('/logs/v1/export/crashes.json', {
            application_id: params.appId,
            date_since: params.dateSince,
            date_until: params.dateUntil,
            fields: CRASH_LOG_FIELDS.join(','),
        })
    } catch (err) {
        // 202 carries a plain-text "added to the queue" body, which the client
        // reports as a non-JSON response. Matched by status, not by class, so a
        // second copy of the core package cannot hide it.
        if ((err as { status?: unknown } | null)?.status === 202) {
            return { status: 'pending' }
        }
        throw err
    }
    if (raw === null) return { status: 'pending' }
    return { status: 'ready', rows: CrashExportSchema.parse(raw).data }
}

/** Polls the export until it is ready or `maxWaitMs` runs out. */
export async function waitForCrashExport(
    client: YandexClient,
    params: { appId: number; dateSince: string; dateUntil: string },
    options: {
        maxWaitMs: number
        pollMs: number
        sleep?: (ms: number) => Promise<void>
    },
): Promise<CrashExport> {
    const sleep =
        options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)))
    const deadline = Date.now() + options.maxWaitMs
    for (;;) {
        const result = await fetchCrashExport(client, params)
        if (result.status === 'ready') return result
        if (Date.now() + options.pollMs > deadline) return result
        await sleep(options.pollMs)
    }
}

export interface CrashFilter {
    crashGroupId?: string
    /** Case-insensitive substring of the crash name or the stack text. */
    match?: string
    appVersion?: string
    appBuild?: string
    os?: 'android' | 'ios'
}

export function filterCrashes(
    rows: CrashRow[],
    filter: CrashFilter,
): CrashRow[] {
    const needle = filter.match?.toLowerCase()
    return rows.filter(row => {
        if (filter.crashGroupId && row.crash_group_id !== filter.crashGroupId) {
            return false
        }
        if (filter.appVersion && row.app_version_name !== filter.appVersion) {
            return false
        }
        if (
            filter.appBuild &&
            String(row.app_build_number ?? '') !== filter.appBuild
        ) {
            return false
        }
        if (filter.os && (row.os_name ?? '').toLowerCase() !== filter.os) {
            return false
        }
        if (needle) {
            const haystack =
                `${row.crash_name ?? ''}\n${row.crash ?? ''}`.toLowerCase()
            if (!haystack.includes(needle)) return false
        }
        return true
    })
}

/**
 * The crashing thread's part of a report: everything before the first blank
 * line (Android dumps every other thread after it), capped at `maxLines`.
 */
export function crashingStack(
    text: string | null | undefined,
    maxLines: number,
): string {
    const lines = (text ?? '').split('\n')
    const blank = lines.findIndex(
        (line, index) => index > 0 && line.trim() === '',
    )
    const head = blank === -1 ? lines : lines.slice(0, blank)
    const kept = head.slice(0, maxLines)
    const dropped = head.length - kept.length
    return dropped > 0
        ? `${kept.join('\n')}\n… ${dropped} more lines`
        : kept.join('\n')
}

export interface CrashGroupSummary {
    crash_group_id: string
    crash_name: string | null
    crashes: number
    versions: string[]
    builds: string[]
}

export function summarizeGroups(rows: CrashRow[]): CrashGroupSummary[] {
    const groups = new Map<string, CrashGroupSummary>()
    for (const row of rows) {
        const group = groups.get(row.crash_group_id) ?? {
            crash_group_id: row.crash_group_id,
            crash_name: row.crash_name ?? null,
            crashes: 0,
            versions: [],
            builds: [],
        }
        group.crashes += 1
        const version = row.app_version_name ?? ''
        const build = String(row.app_build_number ?? '')
        if (version && !group.versions.includes(version))
            group.versions.push(version)
        if (build && !group.builds.includes(build)) group.builds.push(build)
        groups.set(row.crash_group_id, group)
    }
    return [...groups.values()].sort((a, b) => b.crashes - a.crashes)
}
