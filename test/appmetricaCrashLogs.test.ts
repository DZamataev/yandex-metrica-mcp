import { YandexClient } from '@boxlab/yandex-mcp-core'
import { describe, expect, test } from 'bun:test'
import {
    CRASH_LOG_FIELDS,
    crashingStack,
    fetchCrashExport,
    filterCrashes,
    summarizeGroups,
    waitForCrashExport,
} from '../src/api/appmetricaCrashLogs.js'

const clientWith = (fetchImpl: unknown) =>
    new YandexClient({
        baseUrl: 'https://api.appmetrica.yandex.ru',
        getToken: async () => 'tok',
        userAgent: 'test/1.0',
        maxConcurrency: 3,
        requestTimeoutMs: 1000,
        fetchImpl: fetchImpl as typeof fetch,
        sleep: async () => {},
    })

const fgs =
    'android.app.RemoteServiceException$ForegroundServiceDidNotStartInTimeException: Context.startForegroundService() did not then call Service.startForeground(): ServiceRecord{efb9f83 u0 com.looky.app/.calls.IncomingCallService}\n' +
    '\tat android.app.ActivityThread.generateForegroundServiceDidNotStartInTimeException(ActivityThread.java:2667)\n' +
    '\n' +
    'main\n  | prio=5\n'

const rows = [
    {
        crash_id: 1,
        crash_group_id: 10,
        crash_name: 'FGS',
        app_version_name: '4.13.0',
        app_build_number: 2437174,
        os_name: 'android',
        crash: fgs,
    },
    {
        crash_id: 2,
        crash_group_id: 10,
        crash_name: 'FGS',
        app_version_name: '4.11.1',
        app_build_number: '2408739',
        os_name: 'android',
        crash: fgs,
    },
    {
        crash_id: 3,
        crash_group_id: 20,
        crash_name: 'NPE',
        app_version_name: '4.13.0',
        app_build_number: '2437174',
        os_name: 'android',
        crash: 'java.lang.NullPointerException\n\tat com.google.common.base.Preconditions.checkNotNull(Preconditions.java:904)',
    },
]

describe('appmetrica crash logs', () => {
    test('requests only crash and app fields and parses rows', async () => {
        let url = ''
        const client = clientWith(async (input: string) => {
            url = input
            return new Response(JSON.stringify({ data: rows }), { status: 200 })
        })
        const result = await fetchCrashExport(client, {
            appId: 42,
            dateSince: '2026-12-11',
            dateUntil: '2026-12-11',
        })
        expect(result.status).toBe('ready')
        expect(
            result.status === 'ready' && result.rows[0]?.crash_group_id,
        ).toBe('10')
        const fields = new URL(url).searchParams.get('fields')!.split(',')
        expect(fields).toEqual([...CRASH_LOG_FIELDS])
        for (const pii of [
            'appmetrica_device_id',
            'device_ipv6',
            'google_aid',
            'ios_ifa',
            'profile_id',
        ]) {
            expect(fields).not.toContain(pii)
        }
    })

    test('a 202 is pending, and waiting polls until the export is ready', async () => {
        let calls = 0
        const client = clientWith(async () => {
            calls += 1
            return calls < 3
                ? new Response('Your query is added to the queue.', {
                      status: 202,
                  })
                : new Response(JSON.stringify({ data: rows }), { status: 200 })
        })
        const params = {
            appId: 42,
            dateSince: '2026-12-11',
            dateUntil: '2026-12-11',
        }
        expect((await fetchCrashExport(client, params)).status).toBe('pending')
        const slept: number[] = []
        const result = await waitForCrashExport(client, params, {
            maxWaitMs: 60_000,
            pollMs: 10,
            sleep: async ms => {
                slept.push(ms)
            },
        })
        expect(result.status).toBe('ready')
        expect(slept.length).toBe(1)
    })

    test('filters by group, substring, version, build and os', () => {
        const parsed = rows.map(row => ({
            ...row,
            crash_id: String(row.crash_id),
            crash_group_id: String(row.crash_group_id),
        }))
        expect(
            filterCrashes(parsed, { match: 'incomingcallservice' }).length,
        ).toBe(2)
        expect(
            filterCrashes(parsed, {
                match: 'Preconditions.java:904',
                appVersion: '4.13.0',
            }).length,
        ).toBe(1)
        expect(filterCrashes(parsed, { appBuild: '2437174' }).length).toBe(2)
        expect(
            filterCrashes(parsed, { crashGroupId: '10', os: 'ios' }).length,
        ).toBe(0)
        const groups = summarizeGroups(parsed)
        expect(groups[0]).toEqual({
            crash_group_id: '10',
            crash_name: 'FGS',
            crashes: 2,
            versions: ['4.13.0', '4.11.1'],
            builds: ['2437174', '2408739'],
        })
    })

    test('keeps only the crashing thread, capped', () => {
        expect(crashingStack(fgs, 40)).not.toContain('prio=5')
        expect(crashingStack(fgs, 1)).toContain('… 1 more lines')
    })
})
