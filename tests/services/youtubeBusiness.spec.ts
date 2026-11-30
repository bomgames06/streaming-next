import { describe, expect, it, onTestFinished, vi } from 'vitest'
import moment from 'moment'
import { browser } from 'wxt/browser'
import YoutubeApi from '@/services/api/youtube/youtubeApi'
import YoutubeBusiness from '@/services/business/youtubeBusiness'
import { sleep } from '@/utils/util'
import {
  STORAGE_KEY_ACCOUNTS_CACHE_STREAMS,
  STORAGE_KEY_YOUTUBE_FEEDS_CACHE,
  STORAGE_KEY_YOUTUBE_LIVES_CACHE,
  STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE,
  type YoutubeLivesCacheStore,
} from '@/types/localStorageKeysTypes'
import {
  apiYoutubeChannel,
  apiYoutubeSubscription,
  apiYoutubeVideo,
  youtubeServer,
  type YoutubeServerData,
} from '@tests/__utils__/youtubeServer'

const hoursAgo = (hours: number) => moment().subtract(hours, 'hours').toISOString()
const hoursFromNow = (hours: number) => moment().add(hours, 'hours').toISOString()

function allowFeeds(allowed = true) {
  return vi.spyOn(browser.permissions, 'contains').mockResolvedValue(allowed as never)
}
async function livesCache(): Promise<YoutubeLivesCacheStore | undefined> {
  const storage = await browser.storage.local.get(STORAGE_KEY_YOUTUBE_LIVES_CACHE)
  return storage[STORAGE_KEY_YOUTUBE_LIVES_CACHE] as YoutubeLivesCacheStore | undefined
}

/**
 * - A: live a1 and a normal video a2, plus a3 published before the feed window
 * - B: two upcoming lives, only the next one is listed
 * - C: two lives at the same time (both listed, more viewers first) and an upcoming one hidden by the lives
 * - D: deleted channel, its feed fails
 * - E: upcoming live way behind schedule and a private video missing from the API
 */
const livesData: YoutubeServerData = {
  feeds: {
    A: [
      { videoId: 'a1', published: hoursAgo(1) },
      { videoId: 'a2', published: hoursAgo(5) },
      { videoId: 'a3', published: hoursAgo(10 * 24) },
    ],
    B: [
      { videoId: 'b1', published: hoursAgo(48) },
      { videoId: 'b2', published: hoursAgo(2) },
    ],
    C: [
      { videoId: 'c1', published: hoursAgo(3) },
      { videoId: 'c2', published: hoursAgo(2) },
      { videoId: 'c3', published: hoursAgo(1) },
    ],
    E: [
      { videoId: 'e1', published: hoursAgo(72) },
      { videoId: 'e2', published: hoursAgo(1) },
    ],
  },
  videos: [
    apiYoutubeVideo('a1', 'A', {
      liveBroadcastContent: 'live',
      channelTitle: 'Alpha',
      title: 'Alpha live',
      liveStreamingDetails: { actualStartTime: '2026-10-23T10:00:00Z', concurrentViewers: '1234' },
    }),
    apiYoutubeVideo('a2', 'A'),
    apiYoutubeVideo('a3', 'A', { liveBroadcastContent: 'live' }),
    apiYoutubeVideo('b1', 'B', {
      liveBroadcastContent: 'upcoming',
      channelTitle: 'Bravo',
      liveStreamingDetails: { scheduledStartTime: hoursFromNow(30) },
    }),
    apiYoutubeVideo('b2', 'B', {
      liveBroadcastContent: 'upcoming',
      channelTitle: 'Bravo',
      title: 'Bravo next',
      liveStreamingDetails: { scheduledStartTime: hoursFromNow(2) },
    }),
    apiYoutubeVideo('c1', 'C', { liveBroadcastContent: 'live', liveStreamingDetails: { concurrentViewers: '5' } }),
    apiYoutubeVideo('c2', 'C', { liveBroadcastContent: 'live', liveStreamingDetails: { concurrentViewers: '50' } }),
    apiYoutubeVideo('c3', 'C', {
      liveBroadcastContent: 'upcoming',
      liveStreamingDetails: { scheduledStartTime: hoursFromNow(1) },
    }),
    apiYoutubeVideo('e1', 'E', {
      liveBroadcastContent: 'upcoming',
      liveStreamingDetails: { scheduledStartTime: hoursAgo(48) },
    }),
  ],
}
const channels = ['A', 'B', 'C', 'D', 'E']

describe('YoutubeBusiness', () => {
  it('Ask the feed permission and authenticate through the background', async () => {
    youtubeServer()
    const requestSpy = vi.spyOn(browser.permissions, 'request').mockResolvedValue(true as never)
    const sendMessageSpy = vi
      .spyOn(browser.runtime, 'sendMessage')
      .mockResolvedValue({ token: 'access-token', expiresAt: 123, refreshToken: 'refresh-token' } as never)

    const result = await YoutubeBusiness.auth()

    expect(requestSpy).toHaveBeenCalledWith({ origins: ['https://www.youtube.com/*'] })
    expect(sendMessageSpy).toHaveBeenCalledWith({ type: 'auth', authType: 'youtube' })
    expect(result).toStrictEqual({
      token: 'access-token',
      expiresAt: 123,
      refreshToken: 'refresh-token',
      user: {
        type: 'youtube',
        id: 'UCme',
        name: 'My channel',
        login: '@me',
        avatarUrl: 'https://yt3/me-240.jpg',
      },
    })
  })
  it('Use a fallback user for Google accounts without channel', async () => {
    youtubeServer({ me: undefined })
    expect(await YoutubeBusiness.getSelfUser('token')).toStrictEqual({
      type: 'youtube',
      id: '',
      name: 'YouTube',
      login: '',
      avatarUrl: undefined,
    })

    youtubeServer({ me: apiYoutubeChannel({ snippet: { title: 'No handle', thumbnails: {} } }) })
    expect(await YoutubeBusiness.getSelfUser('token')).toMatchObject({ id: 'UCme', login: 'UCme' })
  })
  it('Revoke through the background and drop the caches', async () => {
    const sendMessageSpy = vi.spyOn(browser.runtime, 'sendMessage').mockResolvedValue(true as never)
    await browser.storage.local.set({
      [STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE]: { accountId: 'UCme', fetchedAt: 1, items: [] },
      [STORAGE_KEY_YOUTUBE_LIVES_CACHE]: { accountId: 'UCme', videos: [], finished: {} },
      other: true,
    })

    await YoutubeBusiness.revoke('token')

    expect(sendMessageSpy).toHaveBeenCalledWith({ type: 'revoke', authType: 'youtube', token: 'token' })
    expect(await browser.storage.local.get(null)).toStrictEqual({ other: true })
  })
  it('Clear only the YouTube data of the caches', async () => {
    await browser.storage.local.set({
      [STORAGE_KEY_ACCOUNTS_CACHE_STREAMS]: { twitch: [{ id: 't' }], youtube: [{ id: 'A' }] },
      [STORAGE_KEY_YOUTUBE_FEEDS_CACHE]: { accountId: 'UCme', feeds: {} },
      [STORAGE_KEY_YOUTUBE_LIVES_CACHE]: { accountId: 'UCme' },
      [STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE]: { accountId: 'UCme' },
    })

    await YoutubeBusiness.clearCache()

    expect(await browser.storage.local.get(null)).toStrictEqual({
      [STORAGE_KEY_ACCOUNTS_CACHE_STREAMS]: { twitch: [{ id: 't' }], youtube: [] },
    })
  })
  it('Map every page of the subscriptions and reuse them for a while', async () => {
    const { subscriptionRequests, data } = youtubeServer({
      subscriptions: [apiYoutubeSubscription('A', 'Alpha'), apiYoutubeSubscription('B', 'Bravo')],
      subscriptionsPageSize: 1,
    })

    const items = await YoutubeBusiness.getStreamersFollowed('token', 'UCme')
    expect(items).toStrictEqual([
      {
        type: 'youtube',
        status: 'stream',
        id: 'A',
        login: 'A',
        name: 'Alpha',
        profileImage: 'https://yt3/A.jpg',
        verified: false,
      },
      expect.objectContaining({ id: 'B', name: 'Bravo' }),
    ])
    expect(subscriptionRequests().map((request) => request.query.get('pageToken'))).toStrictEqual([null, '1'])
    expect(subscriptionRequests()[0].headers.Authorization).toBe('Bearer token')

    // Cached
    data.subscriptions = []
    expect(await YoutubeBusiness.getStreamersFollowed('token', 'UCme')).toHaveLength(2)
    expect(subscriptionRequests()).toHaveLength(2)

    // Forced or of another account
    expect(await YoutubeBusiness.getStreamersFollowed('token', 'UCme', true)).toStrictEqual([])
    data.subscriptions = [apiYoutubeSubscription('C', 'Charlie')]
    expect((await YoutubeBusiness.getStreamersFollowed('token', 'UCother')).map((item) => item.id)).toStrictEqual(['C'])
    expect(subscriptionRequests()).toHaveLength(4)
  })
  it('Find nothing without the feed permission', async () => {
    const { http } = youtubeServer(livesData)
    allowFeeds(false)

    expect(await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels)).toStrictEqual({
      onlines: [],
      upcomings: [],
      missingPermission: true,
    })
    expect(http.requests).toHaveLength(0)
  })
  it('Classify the recent videos of the feeds, every live and one upcoming for each channel', async () => {
    const { videoRequests, feedRequests } = youtubeServer(livesData)
    allowFeeds()

    const result = await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels)

    expect(result.missingPermission).toBe(false)
    expect(result.onlines.map((item) => [item.id, item.videoId])).toStrictEqual([
      ['A', 'a1'],
      ['C', 'c2'],
      ['C', 'c1'],
    ])
    expect(result.onlines[0]).toMatchObject({
      type: 'youtube',
      status: 'online',
      login: 'A',
      name: 'Alpha',
      title: 'Alpha live',
      viewerCount: 1234,
      verified: false,
    })
    expect(result.onlines[0].startedAt.toISOString()).toBe('2026-10-23T10:00:00.000Z')
    const previewImage = result.onlines[0].previewImage as (width: number, height: number, dump?: string) => string
    expect(previewImage(290, 163)).toBe('https://i.ytimg.com/vi/a1/mqdefault.jpg')
    expect(previewImage(290, 163, '9')).toBe('https://i.ytimg.com/vi/a1/mqdefault.jpg?dump=9')

    // The next upcoming of B, C is live and E is too late
    expect(result.upcomings).toHaveLength(1)
    expect(result.upcomings[0]).toMatchObject({
      type: 'youtube',
      status: 'upcoming',
      id: 'B',
      name: 'Bravo',
      title: 'Bravo next',
      videoId: 'b2',
      previewImage: 'https://i.ytimg.com/vi/b2/mqdefault.jpg',
    })
    expect(result.upcomings[0].scheduledAt.toISOString()).toBe(
      livesData.videos![4].liveStreamingDetails!.scheduledStartTime
    )

    // Every channel feed is read, only the recent videos are checked in a single request
    expect(feedRequests().map((request) => request.query.get('channel_id'))).toStrictEqual(channels)
    expect(videoRequests()).toHaveLength(1)
    expect(videoRequests()[0].query.get('id')!.split(',').sort()).toStrictEqual(
      ['a1', 'a2', 'b1', 'b2', 'c1', 'c2', 'c3', 'e1', 'e2'].sort()
    )
    expect(videoRequests()[0].query.get('part')).toBe('snippet,liveStreamingDetails')
    expect(videoRequests()[0].headers.Authorization).toBe('Bearer token')

    // Normal and missing videos are finished, the lives are kept for the cache
    const cache = await livesCache()
    expect(Object.keys(cache!.finished).sort()).toStrictEqual(['a2', 'e2'])
    expect(cache!.videos.map((video) => video.id).sort()).toStrictEqual(['a1', 'b1', 'b2', 'c1', 'c2', 'c3', 'e1'])
  })
  it('Reuse the lives for a while and never check finished videos again', async () => {
    const { videoRequests, feedRequests, data } = youtubeServer(livesData)
    allowFeeds()

    const first = await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels)

    // Within the cache time nothing is requested
    data.videos = []
    const cached = await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels)
    expect(cached.onlines.map((item) => item.videoId)).toStrictEqual(first.onlines.map((item) => item.videoId))
    expect(cached.upcomings.map((item) => item.videoId)).toStrictEqual(['b2'])
    expect(feedRequests()).toHaveLength(channels.length)
    expect(videoRequests()).toHaveLength(1)

    // Forced, the lives ended (missing from the API) and the finished videos are not checked
    const forced = await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels, true)
    expect(forced).toStrictEqual({ onlines: [], upcomings: [], missingPermission: false })
    expect(videoRequests()).toHaveLength(2)
    expect(videoRequests()[1].query.get('id')!.split(',').sort()).toStrictEqual(
      ['a1', 'b1', 'b2', 'c1', 'c2', 'c3', 'e1'].sort()
    )

    // Everything is finished now, no video request at all
    await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels, true)
    expect(videoRequests()).toHaveLength(2)
  })
  it('Share one fetch between the popup and the background', async () => {
    const { videoRequests, feedRequests } = youtubeServer(livesData)
    allowFeeds()
    // jsdom has no Web Locks
    let last: Promise<unknown> = Promise.resolve()
    const request = vi.fn((_name: string, handler: () => Promise<unknown>) => (last = last.then(handler, handler)))
    vi.stubGlobal('navigator', { ...navigator, locks: { request } })
    onTestFinished(() => void vi.unstubAllGlobals())

    const [popup, background, refresh] = await Promise.all([
      YoutubeBusiness.getLivesFollowed('token', 'UCme', channels),
      YoutubeBusiness.getLivesFollowed('token', 'UCme', channels),
      YoutubeBusiness.getLivesFollowed('token', 'UCme', channels, true),
    ])

    expect(request).toHaveBeenCalledTimes(3)
    expect(popup.onlines.map((item) => item.videoId)).toStrictEqual(['a1', 'c2', 'c1'])
    for (const lives of [background, refresh])
      expect(lives.onlines.map((item) => item.videoId)).toStrictEqual(['a1', 'c2', 'c1'])
    expect(feedRequests()).toHaveLength(channels.length)
    expect(videoRequests()).toHaveLength(1)

    // A refresh asked later fetches again
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 1000)
    await YoutubeBusiness.getLivesFollowed('token', 'UCme', channels, true)
    expect(feedRequests()).toHaveLength(channels.length * 2)
  })
  it('Read every feed at the same time', async () => {
    const ids = Array.from({ length: 70 }, (_, index) => `UC${index}`)
    youtubeServer({ videos: [] })
    allowFeeds()
    let running = 0
    let peak = 0
    vi.spyOn(YoutubeApi.feeds, 'videos').mockImplementation(async (channelId) => {
      peak = Math.max(peak, ++running)
      await sleep(1)
      running--
      if (channelId === 'UC3') throw new Error('timeout of 25000ms exceeded')
      return { expiresAt: 0, entries: [] }
    })

    expect(await YoutubeBusiness.getLivesFollowed('token', 'UCme', ids)).toStrictEqual({
      onlines: [],
      upcomings: [],
      missingPermission: false,
    })
    expect(YoutubeApi.feeds.videos).toHaveBeenCalledTimes(70)
    expect(peak).toBe(70)
  })
  it('Read a feed again only after it expires', async () => {
    const { feedRequests, videoRequests, data } = youtubeServer({
      feeds: { A: [{ videoId: 'a1', published: hoursAgo(1) }], B: [] },
      feedsExpireAt: Date.now() + 10 * 60 * 1000,
      videos: [apiYoutubeVideo('a1', 'A', { liveBroadcastContent: 'live' })],
    })
    allowFeeds()
    await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A', 'B'])
    expect(feedRequests()).toHaveLength(2)

    // The lives are still checked, a new channel has no feed yet
    data.feeds!.C = []
    const lives = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A', 'B', 'C'], true)
    expect(lives.onlines.map((item) => item.videoId)).toStrictEqual(['a1'])
    expect(videoRequests()).toHaveLength(2)
    expect(feedRequests().map((request) => request.query.get('channel_id'))).toStrictEqual(['A', 'B', 'C'])

    // The feeds of another account are not used
    await YoutubeBusiness.getLivesFollowed('token', 'UCother', ['A'])
    expect(feedRequests()).toHaveLength(4)

    // Expired, one that fails keeps its last entries
    const now = Date.now() + 11 * 60 * 1000
    vi.spyOn(Date, 'now').mockReturnValue(now)
    data.feeds = {}
    const failed = await YoutubeBusiness.getLivesFollowed('token', 'UCother', ['A'], true)
    expect(feedRequests()).toHaveLength(5)
    expect(failed.onlines.map((item) => item.videoId)).toStrictEqual(['a1'])

    // A wrong clock does not keep a feed for more than 15 minutes
    data.feeds = { A: [] }
    data.feedsExpireAt = now + 24 * 60 * 60 * 1000
    await YoutubeBusiness.getLivesFollowed('token', 'UCother', ['A'], true)
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60 * 1000)
    await YoutubeBusiness.getLivesFollowed('token', 'UCother', ['A'], true)
    expect(feedRequests()).toHaveLength(7)
  })
  it('Expire old finished videos and discard the cache of another account', async () => {
    const { videoRequests } = youtubeServer({
      feeds: { A: [{ videoId: 'a1', published: hoursAgo(1) }] },
      videos: [apiYoutubeVideo('a1', 'A')],
    })
    allowFeeds()
    const old = Date.now() - 8 * 24 * 60 * 60 * 1000
    await browser.storage.local.set({
      [STORAGE_KEY_YOUTUBE_LIVES_CACHE]: {
        accountId: 'UCother',
        fetchedAt: Date.now(),
        videos: [apiYoutubeVideo('x1', 'X', { liveBroadcastContent: 'live' })],
        finished: { a1: Date.now() },
      },
    })

    // The cache of the other account is not used, even fresh
    const result = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'])
    expect(result.onlines).toStrictEqual([])
    expect(videoRequests()[0].query.get('id')).toBe('a1')

    const cache = await livesCache()
    await browser.storage.local.set({
      [STORAGE_KEY_YOUTUBE_LIVES_CACHE]: { ...cache, finished: { ...cache!.finished, gone: old } },
    })
    await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'], true)
    expect(Object.keys((await livesCache())!.finished)).toStrictEqual(['a1'])
  })
  it('Keep checking the lives missing from the feeds until they end', async () => {
    const { videoRequests, data } = youtubeServer({
      feeds: { A: [{ videoId: 'a1', published: hoursAgo(1) }], B: [{ videoId: 'b1', published: hoursAgo(1) }] },
      videos: [
        apiYoutubeVideo('a1', 'A', { liveBroadcastContent: 'live' }),
        apiYoutubeVideo('b1', 'B', { liveBroadcastContent: 'live' }),
      ],
    })
    allowFeeds()

    const first = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A', 'B'])
    expect(first.onlines.map((item) => item.videoId)).toStrictEqual(['a1', 'b1'])

    // The feed of A fails and B was unsubscribed, the live of A is still online
    data.feeds = {}
    const failed = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'], true)
    expect(failed.onlines.map((item) => item.videoId)).toStrictEqual(['a1'])
    expect(videoRequests()[1].query.get('id')).toBe('a1')

    // The live ended, it is finished and not checked again
    data.videos = [apiYoutubeVideo('a1', 'A')]
    const ended = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'], true)
    expect(ended.onlines).toStrictEqual([])
    expect(Object.keys((await livesCache())!.finished)).toStrictEqual(['a1'])
    await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'], true)
    expect(videoRequests()).toHaveLength(3)
  })
  it('Find the lives published long before from the lives feed of the channel', async () => {
    // Lives scheduled 10 days before, out of the feed window, and a 24/7 live already pushed out of the videos feed
    const { videoRequests, livesFeedRequests, data } = youtubeServer({
      feeds: {
        UCcaze: [
          { videoId: 'match1', published: hoursAgo(10 * 24) },
          { videoId: 'match2', published: hoursAgo(10 * 24) },
          { videoId: 'clip', published: hoursAgo(1) },
        ],
        UCnone: [{ videoId: 'n1', published: hoursAgo(1) }],
      },
      livesFeeds: {
        UCcaze: [
          { videoId: 'match1', published: hoursAgo(10 * 24) },
          { videoId: 'match2', published: hoursAgo(10 * 24) },
          { videoId: 'radio', published: hoursAgo(60 * 24) },
          { videoId: 'ended', published: hoursAgo(30 * 24) },
        ],
      },
      videos: [
        apiYoutubeVideo('match1', 'UCcaze', {
          liveBroadcastContent: 'live',
          liveStreamingDetails: { concurrentViewers: '201000' },
        }),
        apiYoutubeVideo('match2', 'UCcaze', {
          liveBroadcastContent: 'live',
          liveStreamingDetails: { concurrentViewers: '56000' },
        }),
        apiYoutubeVideo('radio', 'UCcaze', {
          liveBroadcastContent: 'live',
          liveStreamingDetails: { concurrentViewers: '2400' },
        }),
        apiYoutubeVideo('clip', 'UCcaze'),
        apiYoutubeVideo('ended', 'UCcaze'),
        apiYoutubeVideo('n1', 'UCnone'),
      ],
    })
    allowFeeds()

    const result = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['UCcaze', 'UCnone'])
    expect(result.onlines.map((item) => [item.id, item.videoId])).toStrictEqual([
      ['UCcaze', 'match1'],
      ['UCcaze', 'match2'],
      ['UCcaze', 'radio'],
    ])
    expect(livesFeedRequests().map((request) => request.query.get('playlist_id'))).toStrictEqual([
      'UULVcaze',
      'UULVnone',
    ])
    expect(videoRequests()[0].query.get('id')!.split(',').sort()).toStrictEqual(
      ['clip', 'ended', 'match1', 'match2', 'n1', 'radio'].sort()
    )

    // One of the lives ended, the other ones are still listed
    data.videos![0] = apiYoutubeVideo('match1', 'UCcaze')
    const next = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['UCcaze', 'UCnone'], true)
    expect(next.onlines.map((item) => item.videoId)).toStrictEqual(['match2', 'radio'])
    // The old finished videos are kept while they are in a feed, so they are not checked again
    expect(videoRequests()[1].query.get('id')!.split(',').sort()).toStrictEqual(['match1', 'match2', 'radio'])
    // A channel that never had a live is not asked for its lives feed again for a while
    expect(livesFeedRequests().filter((request) => request.query.get('playlist_id') === 'UULVnone')).toHaveLength(1)
    expect(livesFeedRequests().filter((request) => request.query.get('playlist_id') === 'UULVcaze')).toHaveLength(2)
  })
  it('Keep checking the upcoming lives missing from the feeds until they start', async () => {
    const { videoRequests, data } = youtubeServer({
      feeds: {
        A: [
          { videoId: 'a1', published: hoursAgo(6 * 24) },
          { videoId: 'a2', published: hoursAgo(6 * 24) },
        ],
      },
      videos: [
        apiYoutubeVideo('a1', 'A', {
          liveBroadcastContent: 'upcoming',
          liveStreamingDetails: { scheduledStartTime: hoursFromNow(30) },
        }),
        apiYoutubeVideo('a2', 'A', {
          liveBroadcastContent: 'upcoming',
          liveStreamingDetails: { scheduledStartTime: hoursFromNow(40) },
        }),
      ],
    })
    allowFeeds()

    const first = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'])
    expect(first.upcomings.map((item) => item.videoId)).toStrictEqual(['a1'])

    // Out of the feed window before they start, a1 starts and a2 is abandoned way behind schedule
    data.feeds = { A: [] }
    data.videos = [
      apiYoutubeVideo('a1', 'A', { liveBroadcastContent: 'live' }),
      apiYoutubeVideo('a2', 'A', {
        liveBroadcastContent: 'upcoming',
        liveStreamingDetails: { scheduledStartTime: hoursAgo(48) },
      }),
    ]
    const started = await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'], true)
    expect(started.onlines.map((item) => item.videoId)).toStrictEqual(['a1'])
    expect(started.upcomings).toStrictEqual([])
    expect(videoRequests()[1].query.get('id')!.split(',').sort()).toStrictEqual(['a1', 'a2'])

    // The abandoned upcoming is not checked anymore
    await YoutubeBusiness.getLivesFollowed('token', 'UCme', ['A'], true)
    expect(videoRequests()[2].query.get('id')).toBe('a1')
  })
  it('Check the videos in requests of 50 ids', async () => {
    const entries = Array.from({ length: 15 }, (_, index) => ({ videoId: `v${index}`, published: hoursAgo(1) }))
    const feeds = Object.fromEntries(
      ['A', 'B', 'C', 'D'].map((channelId) => [
        channelId,
        entries.map((entry) => ({ ...entry, videoId: `${channelId}-${entry.videoId}` })),
      ])
    )
    const { videoRequests, feedRequests } = youtubeServer({ feeds, videos: [] })
    allowFeeds()

    await YoutubeBusiness.getLivesFollowed('token', 'UCme', Object.keys(feeds))

    expect(feedRequests()).toHaveLength(4)
    expect(videoRequests().map((request) => request.query.get('id')!.split(',').length)).toStrictEqual([50, 10])
  })
})
