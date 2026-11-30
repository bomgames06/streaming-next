import AxiosBase from '@/services/base/axiosBase'
import type { YoutubeFeedType } from '@/services/api/youtube/types/youtubeApiType'

// A feed that hangs must not hold the lives of the other channels
const FEED_TIMEOUT = 25 * 1000

// Public RSS feeds with the last 15 videos, they cost no API quota but need the youtube.com host permission
export default class YoutubeFeedEndpoint extends AxiosBase {
  constructor() {
    super(import.meta.env.VITE_APP_FEED_YOUTUBE_URL)
  }

  async videos(channelId: string): Promise<YoutubeFeedType> {
    return this.feed(channelId, { channel_id: channelId })
  }

  /**
   * Lives of the channel, from its automatic "UULV" playlist. Lives are published when they are scheduled, often more
   * than a week before, and 24/7 lives are older still, so they are soon pushed out of the videos feed.
   * Rejected with 404 when the channel never had a live.
   */
  async lives(channelId: string): Promise<YoutubeFeedType> {
    return this.feed(channelId, { playlist_id: `UULV${channelId.replace(/^UC/, '')}` })
  }

  private async feed(channelId: string, params: Record<string, string>): Promise<YoutubeFeedType> {
    const response = await this.axios({ responseType: 'text', timeout: FEED_TIMEOUT }).get<string>('/videos.xml', {
      params,
    })

    // Parsed with regex because the background service worker has no DOMParser
    const entries = Array.from(response.data.matchAll(/<entry>([\s\S]*?)<\/entry>/g)).flatMap(([, entry]) => {
      const videoId = entry.match(/<yt:videoId>([^<]+)<\/yt:videoId>/)?.[1]
      const published = entry.match(/<published>([^<]+)<\/published>/)?.[1]
      if (!videoId || !published) return []
      return [{ videoId, channelId, published }]
    })

    return { expiresAt: Date.parse(String(response.headers.expires)) || 0, entries }
  }
}
