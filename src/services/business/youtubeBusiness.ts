import YoutubeApi from '@/services/api/youtube/youtubeApi'
import type { AccountTokenType, AuthenticatedType, User } from '@/types/userType'
import type { AuthBackgroundMessageType, RevokeBackgroundMessageType } from '@/background/types/backgroundMessageType'
import { browser } from 'wxt/browser'
import type {
  StreamItemLiveOnlineType,
  StreamItemLiveStreamType,
  StreamItemLiveUpcomingType,
} from '@/components/listStream/types/streamItemType'
import moment from 'moment'
import { orderBy, pickBy, uniq, uniqBy } from 'lodash'
import { withLock } from '@/utils/util'
import { HttpStatusCode, isAxiosError } from 'axios'
import type {
  YoutubeApiThumbnailsType,
  YoutubeApiVideoType,
  YoutubeFeedEntryType,
  YoutubeFeedType,
} from '@/services/api/youtube/types/youtubeApiType'
import type {
  StorageLocalTypes,
  YoutubeFeedsCacheStore,
  YoutubeLivesCacheStore,
  YoutubeSubscriptionsCacheStore,
} from '@/types/localStorageKeysTypes'
import {
  STORAGE_KEY_ACCOUNTS_CACHE_STREAMS,
  STORAGE_KEY_YOUTUBE_FEEDS_CACHE,
  STORAGE_KEY_YOUTUBE_LIVES_CACHE,
  STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE,
} from '@/types/localStorageKeysTypes'
import type { AccountCacheStreamsDataStore } from '@/store/system/types/systemStoreType'

const FEED_ORIGIN = 'https://www.youtube.com/*'
// The YouTube API quota is small, so the data is reused for a while
const SUBSCRIPTIONS_CACHE_TIME = 30 * 60 * 1000
const LIVES_CACHE_TIME = 2 * 60 * 1000
// Lives are published on the feed when they are scheduled, usually some days before they start
const FEED_WINDOW = 7 * 24 * 60 * 60 * 1000
// YouTube keeps each feed for 15 minutes, a wrong clock must not keep it for longer
const FEED_CACHE_TIME = 15 * 60 * 1000
const LIVES_LOCK = 'youtubeLives'
// Upcoming lives this late are usually abandoned schedules or permanent waiting rooms
const UPCOMING_LATE_LIMIT = 24 * 60 * 60 * 1000
// The lives feed of a channel is cached with the videos feeds, by this prefix and the channel id
const LIVES_FEED_KEY = 'lives:'

export type YoutubeLivesFollowed = {
  onlines: StreamItemLiveOnlineType[]
  upcomings: StreamItemLiveUpcomingType[]
  // Without the youtube.com permission the feeds can't be read, so no live is found
  missingPermission: boolean
}

function thumbnailUrl(thumbnails: YoutubeApiThumbnailsType): string | undefined {
  return (thumbnails.medium ?? thumbnails.high ?? thumbnails.default)?.url
}

function youtubeVideoToStreamOnline(value: YoutubeApiVideoType): StreamItemLiveOnlineType {
  const image = thumbnailUrl(value.snippet.thumbnails)
  const viewerCount = Number(value.liveStreamingDetails?.concurrentViewers)

  return {
    type: 'youtube',
    status: 'online',
    id: value.snippet.channelId,
    login: value.snippet.channelId,
    name: value.snippet.channelTitle,
    title: value.snippet.title,
    viewerCount: Number.isNaN(viewerCount) ? undefined : viewerCount,
    startedAt: moment(value.liveStreamingDetails?.actualStartTime ?? value.snippet.publishedAt),
    // The live thumbnail keeps the same url while its image changes
    previewImage: image ? (_width, _height, dump) => (dump ? `${image}?dump=${dump}` : image) : undefined,
    verified: false,
    videoId: value.id,
  }
}
function scheduledAt(value: YoutubeApiVideoType): moment.Moment {
  return moment(value.liveStreamingDetails?.scheduledStartTime ?? value.snippet.publishedAt)
}
function isLateUpcoming(value: YoutubeApiVideoType): boolean {
  return moment().diff(scheduledAt(value)) >= UPCOMING_LATE_LIMIT
}
function youtubeVideoToStreamUpcoming(value: YoutubeApiVideoType): StreamItemLiveUpcomingType {
  return {
    type: 'youtube',
    status: 'upcoming',
    id: value.snippet.channelId,
    login: value.snippet.channelId,
    name: value.snippet.channelTitle,
    title: value.snippet.title,
    scheduledAt: scheduledAt(value),
    previewImage: thumbnailUrl(value.snippet.thumbnails),
    verified: false,
    videoId: value.id,
  }
}

/**
 * Every live of a channel (channels like sports ones stream several at the same time), the one with more viewers
 * first. Only the next upcoming of a channel that is not live, so a channel with many schedules does not fill the list.
 */
function videosToLives(videos: YoutubeApiVideoType[]): Omit<YoutubeLivesFollowed, 'missingPermission'> {
  const onlines = orderBy(
    videos.filter((value) => value.snippet.liveBroadcastContent === 'live').map(youtubeVideoToStreamOnline),
    [(value) => value.viewerCount ?? 0],
    ['desc']
  )
  const upcomings = uniqBy(
    orderBy(
      videos
        .filter((value) => value.snippet.liveBroadcastContent === 'upcoming' && !isLateUpcoming(value))
        .map(youtubeVideoToStreamUpcoming)
        .filter((value) => !onlines.some((online) => online.id === value.id)),
      [(value) => value.scheduledAt.valueOf()],
      ['asc']
    ),
    'id'
  )

  return { onlines, upcomings }
}

async function readSubscriptionsCache(accountId: string): Promise<YoutubeSubscriptionsCacheStore | undefined> {
  const storage = (await browser.storage.local.get(
    STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE
  )) as Partial<StorageLocalTypes>
  const cache = storage[STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE]
  return cache?.accountId === accountId ? cache : undefined
}
async function readLivesCache(accountId: string): Promise<YoutubeLivesCacheStore> {
  const storage = (await browser.storage.local.get(STORAGE_KEY_YOUTUBE_LIVES_CACHE)) as Partial<StorageLocalTypes>
  const cache = storage[STORAGE_KEY_YOUTUBE_LIVES_CACHE]
  return cache?.accountId === accountId ? cache : { accountId, videos: [], finished: {} }
}
async function readFeedsCache(accountId: string): Promise<YoutubeFeedsCacheStore['feeds']> {
  const storage = (await browser.storage.local.get(STORAGE_KEY_YOUTUBE_FEEDS_CACHE)) as Partial<StorageLocalTypes>
  const cache = storage[STORAGE_KEY_YOUTUBE_FEEDS_CACHE]
  return cache?.accountId === accountId ? cache.feeds : {}
}

const YoutubeBusiness = {
  async auth(): Promise<AuthenticatedType> {
    // Must be the first call, the browser only shows the permission prompt while handling the user click
    await this.requestFeedPermission()

    const message: AuthBackgroundMessageType = { type: 'auth', authType: 'youtube' }
    const { token, expiresAt, refreshToken }: AccountTokenType = await browser.runtime.sendMessage(message)
    const user = await this.getSelfUser(token)

    return { token, user, expiresAt, refreshToken }
  },
  async revoke(token: string) {
    const message: RevokeBackgroundMessageType = {
      type: 'revoke',
      authType: 'youtube',
      token,
    }
    await browser.runtime.sendMessage(message)
    await this.clearCache()
  },
  async clearCache() {
    await browser.storage.local.remove([
      STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE,
      STORAGE_KEY_YOUTUBE_LIVES_CACHE,
      STORAGE_KEY_YOUTUBE_FEEDS_CACHE,
    ])

    // The pages keep the last subscriptions there too, with the channels of the other platforms
    const storage = await browser.storage.local.get(STORAGE_KEY_ACCOUNTS_CACHE_STREAMS)
    const streams = storage[STORAGE_KEY_ACCOUNTS_CACHE_STREAMS] as AccountCacheStreamsDataStore | undefined
    if (streams?.youtube?.length)
      await browser.storage.local.set({ [STORAGE_KEY_ACCOUNTS_CACHE_STREAMS]: { ...streams, youtube: [] } })
  },
  async requestFeedPermission(): Promise<boolean> {
    return browser.permissions.request({ origins: [FEED_ORIGIN] })
  },
  async hasFeedPermission(): Promise<boolean> {
    return browser.permissions.contains({ origins: [FEED_ORIGIN] })
  },
  async getSelfUser(token: string): Promise<User> {
    const channel = await YoutubeApi.channels.self(token)

    return {
      type: 'youtube',
      id: channel?.id ?? '',
      name: channel?.snippet.title ?? 'YouTube',
      login: channel?.snippet.customUrl ?? channel?.id ?? '',
      avatarUrl: channel && thumbnailUrl(channel.snippet.thumbnails),
    }
  },
  async getStreamersFollowed(token: string, accountId: string, force?: boolean): Promise<StreamItemLiveStreamType[]> {
    const cache = await readSubscriptionsCache(accountId)
    if (!force && cache && Date.now() - cache.fetchedAt < SUBSCRIPTIONS_CACHE_TIME) return cache.items

    const subscriptions = await YoutubeApi.subscriptions.mine(token)
    const items: StreamItemLiveStreamType[] = subscriptions.map((value) => ({
      type: 'youtube',
      status: 'stream',
      id: value.snippet.resourceId.channelId,
      login: value.snippet.resourceId.channelId,
      name: value.snippet.title,
      profileImage: thumbnailUrl(value.snippet.thumbnails),
      verified: false,
    }))

    const newCache: YoutubeSubscriptionsCacheStore = { accountId, fetchedAt: Date.now(), items }
    await browser.storage.local.set({ [STORAGE_KEY_YOUTUBE_SUBSCRIPTIONS_CACHE]: newCache })

    return items
  },
  /** Lives of the cache while they are recent, only one page (or the background) fetches them at a time */
  async getLivesFollowed(
    token: string,
    accountId: string,
    channelIds: string[],
    force?: boolean
  ): Promise<YoutubeLivesFollowed> {
    const cache = await readLivesCache(accountId)
    if (!force && cache.fetchedAt && Date.now() - cache.fetchedAt < LIVES_CACHE_TIME)
      return { ...videosToLives(cache.videos), missingPermission: false }

    if (!(await this.hasFeedPermission())) return { onlines: [], upcomings: [], missingPermission: true }

    return withLock(LIVES_LOCK, async () => {
      // Fetched by the popup or the background while waiting for the lock
      const current = await readLivesCache(accountId)
      if (current.fetchedAt && current.fetchedAt !== cache.fetchedAt)
        return { ...videosToLives(current.videos), missingPermission: false }

      return this.fetchLives(token, accountId, channelIds, current)
    })
  },
  /** Recent videos of the channels, only the expired feeds are requested (all of them at the same time) */
  async fetchFeedEntries(accountId: string, channelIds: string[]): Promise<YoutubeFeedEntryType[]> {
    const now = Date.now()
    const cache = await readFeedsCache(accountId)
    const recent = (entries: YoutubeFeedEntryType[]) =>
      entries.filter((value) => now - Date.parse(value.published) < FEED_WINDOW)

    async function readFeed(
      key: string,
      fetchFeed: () => Promise<YoutubeFeedType>,
      filter: (entries: YoutubeFeedEntryType[]) => YoutubeFeedEntryType[]
    ): Promise<[string, YoutubeFeedType]> {
      const cached = cache[key] ?? { expiresAt: 0, entries: [] }
      if (cached.expiresAt > now) return [key, { ...cached, entries: filter(cached.entries) }]
      try {
        const { expiresAt, entries } = await fetchFeed()
        return [key, { expiresAt: Math.min(expiresAt, now + FEED_CACHE_TIME), entries: filter(entries) }]
      } catch (e) {
        // Most channels never had a live, their lives feed is missing and must not be requested every time
        if (key.startsWith(LIVES_FEED_KEY) && isAxiosError(e) && e.response?.status === HttpStatusCode.NotFound)
          return [key, { expiresAt: now + FEED_CACHE_TIME, entries: [] }]
        // A failed feed (like a deleted channel) must not hide the lives of the other channels
        return [key, { expiresAt: 0, entries: filter(cached.entries) }]
      }
    }

    // Every live of the lives feed is checked, however old: 24/7 lives and lives scheduled weeks before
    const feeds = await Promise.all(
      channelIds.flatMap((channelId) => [
        readFeed(channelId, () => YoutubeApi.feeds.videos(channelId), recent),
        readFeed(
          `${LIVES_FEED_KEY}${channelId}`,
          () => YoutubeApi.feeds.lives(channelId),
          (entries) => entries
        ),
      ])
    )

    const newCache: YoutubeFeedsCacheStore = { accountId, feeds: Object.fromEntries(feeds) }
    await browser.storage.local.set({ [STORAGE_KEY_YOUTUBE_FEEDS_CACHE]: newCache })

    return feeds.flatMap(([, feed]) => feed.entries)
  },
  /**
   * The search endpoint costs 100 quota units by call, so the recent videos come from the free RSS feeds and only
   * them are checked with the videos endpoint (1 unit for 50 videos).
   * Videos that will never be live are remembered, so each video is usually checked only once.
   */
  async fetchLives(
    token: string,
    accountId: string,
    channelIds: string[],
    cache: YoutubeLivesCacheStore
  ): Promise<YoutubeLivesFollowed> {
    const now = Date.now()
    const entries = await this.fetchFeedEntries(accountId, channelIds)

    const entryIds = uniq(entries.map((value) => value.videoId))
    const entryIdSet = new Set(entryIds)
    // The lives feed keeps old ended lives, they stay finished while they are in a feed
    const finished = pickBy(cache.finished, (_checkedAt, id) => entryIdSet.has(id))
    // A feed that fails for a moment, or a live pushed out of the feeds by new ones, would end the live and notify it
    // again when it comes back, so the lives of the last fetch are checked until they end
    const carried = cache.videos.filter(
      (value) =>
        (value.snippet.liveBroadcastContent === 'live' ||
          (value.snippet.liveBroadcastContent === 'upcoming' && !isLateUpcoming(value))) &&
        channelIds.includes(value.snippet.channelId) &&
        !entryIdSet.has(value.id)
    )
    const ids = [...entryIds, ...carried.map((value) => value.id)].filter((id) => !(id in finished))
    const videos = ids.length ? await YoutubeApi.videos.videosByIds(token, ids) : []

    for (const id of ids) {
      const video = videos.find((value) => value.id === id)
      // Missing videos are private or deleted
      if (!video || video.snippet.liveBroadcastContent === 'none') finished[id] = now
    }

    const lives = videos.filter((value) => value.snippet.liveBroadcastContent !== 'none')
    const newCache: YoutubeLivesCacheStore = { accountId, fetchedAt: now, videos: lives, finished }
    await browser.storage.local.set({ [STORAGE_KEY_YOUTUBE_LIVES_CACHE]: newCache })

    return { ...videosToLives(lives), missingPermission: false }
  },
}

export default YoutubeBusiness
