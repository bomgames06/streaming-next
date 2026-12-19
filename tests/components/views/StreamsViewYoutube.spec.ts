import { describe, expect, it, vi } from 'vitest'
import type { StreamItemLiveOnlineType } from '@/components/listStream/types/streamItemType'
import moment from 'moment'
import { flushPromises } from '@vue/test-utils'
import { browser } from 'wxt/browser'
import { fakeBrowser } from 'wxt/testing/fake-browser'
import StreamsView from '@/components/views/streams/StreamsView.vue'
import StreamListItem from '@/components/listStream/StreamListItem.vue'
import StreamList from '@/components/listStream/StreamList.vue'
import emitter from '@/events'
import { bodyFind, mountWithStore, settle } from '@tests/__utils__/util'
import { twitchServer } from '@tests/__utils__/twitchServer'
import { account, apiFollowed, apiStream, apiUser } from '@tests/__utils__/fixtures'
import {
  apiYoutubeSubscription,
  apiYoutubeVideo,
  youtubeAccount,
  youtubeServer,
  type YoutubeServerData,
} from '@tests/__utils__/youtubeServer'

const hoursAgo = (hours: number) => moment().subtract(hours, 'hours').toISOString()

// Twitch: Alpha online, Charlie offline. YouTube: Yankee live, Zulu scheduled, Xray offline
const youtubeData: YoutubeServerData = {
  subscriptions: [
    apiYoutubeSubscription('UCy', 'Yankee'),
    apiYoutubeSubscription('UCz', 'Zulu'),
    apiYoutubeSubscription('UCx', 'Xray'),
  ],
  feeds: {
    UCy: [{ videoId: 'y1', published: hoursAgo(1) }],
    UCz: [{ videoId: 'z1', published: hoursAgo(1) }],
    UCx: [{ videoId: 'x1', published: hoursAgo(1) }],
  },
  videos: [
    apiYoutubeVideo('y1', 'UCy', {
      liveBroadcastContent: 'live',
      channelTitle: 'Yankee',
      title: 'Yankee live',
      liveStreamingDetails: { actualStartTime: hoursAgo(1), concurrentViewers: '700' },
    }),
    apiYoutubeVideo('z1', 'UCz', {
      liveBroadcastContent: 'upcoming',
      channelTitle: 'Zulu',
      title: 'Zulu soon',
      liveStreamingDetails: { scheduledStartTime: moment().add(2, 'hours').toISOString() },
    }),
    apiYoutubeVideo('x1', 'UCx'),
  ],
}

async function mountView(options?: {
  state?: Record<string, unknown>
  youtube?: YoutubeServerData
  feedsAllowed?: boolean
}) {
  // The background answers the badge messages
  fakeBrowser.runtime.onMessage.addListener(() => undefined)
  vi.spyOn(browser.permissions, 'contains').mockResolvedValue((options?.feedsAllowed ?? true) as never)
  const twitch = twitchServer({
    followedStreams: [apiStream({ user_id: '1', user_login: 'alpha', user_name: 'Alpha', viewer_count: 10 })],
    followedChannels: ['1', '3'].map((id) => apiFollowed({ broadcaster_id: id })),
    users: [
      apiUser({ id: '1', login: 'alpha', display_name: 'Alpha' }),
      apiUser({ id: '3', login: 'charlie', display_name: 'Charlie' }),
    ],
  })
  const youtube = youtubeServer({ ...youtubeData, ...options?.youtube }, twitch.http)
  const result = mountWithStore(StreamsView, {
    state: {
      accounts: { twitch: account(), youtube: youtubeAccount() },
      notificationType: 'partial',
      ...options?.state,
    },
  })
  await flushPromises()
  return { ...result, ...youtube }
}
function names(wrapper: Awaited<ReturnType<typeof mountView>>['wrapper']) {
  return wrapper
    .findAllComponents(StreamListItem)
    .filter((item) => item.isVisible())
    .map((item) => item.props('item').name)
}

describe('StreamsView.vue with YouTube', () => {
  it('List the YouTube lives with the Twitch ones, then the scheduled ones', async () => {
    const { wrapper, system } = await mountView()

    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Zulu'])
    const items = wrapper.findAllComponents(StreamListItem).map((item) => item.props('item'))
    expect(items[1]).toMatchObject({ type: 'youtube', status: 'online', id: 'UCy', videoId: 'y1', viewerCount: 700 })
    expect(items[2]).toMatchObject({ type: 'youtube', status: 'upcoming', id: 'UCz', videoId: 'z1' })

    expect(wrapper.text()).toContain('Yankee live')
    expect(wrapper.text()).toContain('Scheduled · in 2 hours')
    expect(wrapper.text()).toContain('Zulu soon')
    expect(system.accountsCacheStreams.youtube!.map((item) => item.name)).toStrictEqual(['Yankee', 'Zulu', 'Xray'])

    // The channels without live are offlines, the scheduled ones are not
    await wrapper.find('button[aria-label="Offlines"]').trigger('click')
    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Zulu', 'Charlie', 'Xray'])
  })
  it('List every live of a channel streaming more than one at the same time', async () => {
    const sendMessage = vi.spyOn(browser.runtime, 'sendMessage')
    const { wrapper } = await mountView({
      youtube: {
        feeds: { ...youtubeData.feeds, UCy: [...youtubeData.feeds!.UCy, { videoId: 'y2', published: hoursAgo(1) }] },
        videos: [
          ...youtubeData.videos!,
          apiYoutubeVideo('y2', 'UCy', {
            liveBroadcastContent: 'live',
            channelTitle: 'Yankee',
            title: 'Yankee second live',
            liveStreamingDetails: { actualStartTime: hoursAgo(1), concurrentViewers: '300' },
          }),
        ],
      },
    })

    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Yankee', 'Zulu'])
    const yankees = wrapper.findAllComponents(StreamListItem).filter((item) => item.props('item').name === 'Yankee')
    expect(yankees.map((item) => (item.props('item') as StreamItemLiveOnlineType).videoId)).toStrictEqual(['y1', 'y2'])
    expect(wrapper.text()).toContain('Yankee second live')
    // The badge counts the channels
    expect(sendMessage).toHaveBeenCalledWith({ type: 'setCountBadge', count: 2 })

    // The context menu opens only on the live clicked
    await yankees[1].find('.v-list-item').trigger('contextmenu')
    await settle()
    expect(document.body.querySelectorAll('.v-menu .v-list')).toHaveLength(1)

    // Offline only when no live of the channel is left
    await wrapper.find('button[aria-label="Offlines"]').trigger('click')
    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Yankee', 'Zulu', 'Charlie', 'Xray'])
  })
  it('Hide the scheduled lives unless filtering by name', async () => {
    const { wrapper, system } = await mountView()

    await wrapper.find('button[aria-label="Scheduled"]').trigger('click')
    expect(system.showUpcomings).toBe(false)
    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee'])

    system.streamFilterComp = 'zul'
    await settle(300)
    expect(names(wrapper)).toStrictEqual(['Zulu'])

    system.streamFilterComp = ''
    await settle(300)
    await wrapper.find('button[aria-label="Scheduled"]').trigger('click')
    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Zulu'])
  })
  it('Filter by platform only with more than one platform', async () => {
    const { wrapper, system } = await mountView()

    // The platforms are on the menu of a single button
    await wrapper.find('[data-testid="stream-types"]').trigger('click')
    await flushPromises()
    bodyFind('[data-testid="stream-type-twitch"]')!.click()
    await flushPromises()
    expect(system.hiddenStreamTypes).toStrictEqual(['twitch'])
    expect(names(wrapper)).toStrictEqual(['Yankee', 'Zulu'])

    bodyFind('[data-testid="stream-type-youtube"]')!.click()
    await flushPromises()
    expect(names(wrapper)).toStrictEqual([])
    bodyFind('[data-testid="stream-type-twitch"]')!.click()
    await flushPromises()
    expect(names(wrapper)).toStrictEqual(['Alpha'])

    // With a single platform the filter disappears and the hidden types are ignored
    system.accounts.twitch!.invalid = true
    await flushPromises()
    expect(wrapper.find('[data-testid="stream-types"]').exists()).toBe(false)
    expect(names(wrapper)).toStrictEqual(['Yankee', 'Zulu'])
  })
  it('Show the notification and favorite badges on the YouTube lives and scheduled ones', async () => {
    const { wrapper } = await mountView({
      state: {
        notifications: [
          { type: 'youtube', id: 'UCy' },
          { type: 'youtube', id: 'UCz' },
        ],
        favorites: [{ type: 'youtube', id: 'UCz' }],
      },
    })
    const badges = (name: string) =>
      wrapper
        .findAllComponents(StreamListItem)
        .find((item) => item.props('item').name === name)!
        .findAll('.badge-item .v-icon')
        .map((icon) => icon.attributes('aria-label'))

    expect(badges('Yankee')).toStrictEqual(['Notification'])
    expect(badges('Zulu')).toStrictEqual(['Notification', 'Favorite'])
    expect(badges('Alpha')).toStrictEqual([])
  })
  it('Sort and favorite the YouTube items like the Twitch ones', async () => {
    const { wrapper, system } = await mountView({ state: { favorites: [{ type: 'youtube', id: 'UCz' }] } })

    system.setStreamOrder('view')
    await nextTick()
    // The scheduled ones are sorted together with the lives, without viewers yet
    expect(names(wrapper)).toStrictEqual(['Zulu', 'Alpha', 'Yankee'])
    system.setStreamOrder('view')
    await nextTick()
    expect(names(wrapper)).toStrictEqual(['Yankee', 'Alpha', 'Zulu'])
    // Still before the offlines
    system.setShowAlwaysOfflines(true)
    await nextTick()
    expect(names(wrapper).slice(0, 3)).toStrictEqual(['Yankee', 'Alpha', 'Zulu'])
    system.setShowAlwaysOfflines(false)

    await wrapper.find('button[aria-label="Favorites"]').trigger('click')
    expect(names(wrapper)).toStrictEqual(['Zulu'])
  })
  it('Open the YouTube video or channel', async () => {
    const createSpy = vi.spyOn(browser.tabs, 'create').mockResolvedValue({} as never)
    const { wrapper } = await mountView({ state: { showAlwaysOfflines: true } })
    const list = wrapper.findComponent(StreamList)
    const item = (name: string) => list.props('items').find((value) => value.name === name)!

    list.findAllComponents(StreamListItem)[0].vm.$emit('itemClick', { item: item('Yankee') })
    list.findAllComponents(StreamListItem)[0].vm.$emit('itemClick', { item: item('Zulu'), middle: true })
    list.findAllComponents(StreamListItem)[0].vm.$emit('itemClick', { item: item('Xray') })

    expect(createSpy.mock.calls).toStrictEqual([
      [{ url: 'https://www.youtube.com/watch?v=y1', active: true }],
      [{ url: 'https://www.youtube.com/watch?v=z1', active: false }],
      [{ url: 'https://www.youtube.com/channel/UCx', active: true }],
    ])
  })
  it('Offer only the YouTube actions on the context menu', async () => {
    const { wrapper } = await mountView()
    const yankee = wrapper.findAllComponents(StreamListItem).find((item) => item.props('item').name === 'Yankee')!

    await yankee.find('.v-list-item').trigger('contextmenu')
    await settle()

    const titles = Array.from(document.body.querySelectorAll('.v-menu .v-list-item-title')).map((title) =>
      title.textContent?.trim()
    )
    expect(titles).toStrictEqual(['Add favorite', 'Enable notification', 'Add to group'])
  })
  it('Tell that the category notifications are only for Twitch', async () => {
    const { wrapper } = await mountView()

    await wrapper.find('button[aria-label="Category"]').trigger('click')
    await settle()

    // Only an icon in the category field, its label tells it
    const icon = document.body.querySelector('.v-dialog [data-testid="twitch-only"]')
    expect(icon?.getAttribute('aria-label')).toBe('Only available for Twitch at the moment')
  })
  it('Ask the feed permission when missing', async () => {
    const { wrapper, http } = await mountView({ feedsAllowed: false })

    expect(names(wrapper)).toStrictEqual(['Alpha'])
    expect(wrapper.text()).toContain('Allow access to the YouTube feeds to find the lives')

    vi.spyOn(browser.permissions, 'contains').mockResolvedValue(true as never)
    const requestSpy = vi.spyOn(browser.permissions, 'request').mockResolvedValue(true as never)
    await wrapper.find('.v-alert button').trigger('click')
    await flushPromises()

    expect(requestSpy).toHaveBeenCalledWith({ origins: ['https://www.youtube.com/*'] })
    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Zulu'])
    expect(wrapper.text()).not.toContain('Allow access to the YouTube feeds')
    expect(http.requests.some((request) => request.url.endsWith('/videos.xml'))).toBe(true)
  })
  it('Keep the feed permission alert at its own height', async () => {
    const { wrapper } = await mountView({ feedsAllowed: false })

    // v-alert is flex: 1 1, it would grow or be squeezed by the list below it
    expect(wrapper.find('.v-alert').classes()).toContain('flex-0-0')
  })
  it('Use the lives cache on mount and skip it on refresh', async () => {
    const { feedRequests, videoRequests, data, wrapper } = await mountView()
    expect(feedRequests()).toHaveLength(3)

    // A new mount within the cache time reads nothing
    wrapper.unmount()
    const second = mountWithStore(StreamsView, {
      state: { accounts: { twitch: account(), youtube: youtubeAccount() } },
    })
    await flushPromises()
    expect(feedRequests()).toHaveLength(3)
    expect(names(second.wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Zulu'])

    // The refresh button forces the fetch, the live ended
    data.videos = data.videos!.map((video) =>
      video.id === 'y1' ? apiYoutubeVideo('y1', 'UCy', { liveStreamingDetails: { actualEndTime: hoursAgo(0) } }) : video
    )
    emitter.emit('refresh')
    await flushPromises()
    expect(feedRequests()).toHaveLength(6)
    expect(videoRequests()).toHaveLength(2)
    expect(names(second.wrapper)).toStrictEqual(['Alpha', 'Zulu'])
  })
  it('Renew the expired token before fetching and clear YouTube when it is rejected', async () => {
    const { wrapper, system, videoRequests, refreshRequests, data } = await mountView({
      state: {
        accounts: {
          twitch: account(),
          youtube: youtubeAccount({ expiresAt: Date.now() - 1000, refreshToken: 'refresh-token' }),
        },
      },
    })

    expect(refreshRequests()[0].body).toStrictEqual({ refreshToken: 'refresh-token' })
    expect(system.accounts.youtube!.token).toBe('renewed-token')
    expect(system.accounts.youtube!.expiresAt).toBeGreaterThan(Date.now())
    expect(videoRequests()[0].headers.Authorization).toBe('Bearer renewed-token')
    expect(names(wrapper)).toStrictEqual(['Alpha', 'Yankee', 'Zulu'])

    // Revoked or expired refresh token
    data.refreshRejected = true
    system.accounts.youtube!.expiresAt = Date.now() - 1000
    emitter.emit('refresh')
    await flushPromises()

    expect(system.accounts.youtube!.invalid).toBe(true)
    expect(names(wrapper)).toStrictEqual(['Alpha'])
  })
})
