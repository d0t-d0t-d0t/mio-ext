export interface TorrentResult {
  title: string
  link: string
  seeders: number
  leechers: number
  downloads: number
  hash: string
  size: number
  accuracy?: 'high' | 'medium' | 'low'
  type?: 'batch' | 'alt' | 'best'
  date?: Date
}

export interface SearchOptions {
  anidbAid?: number
  anidbEid?: number
  anilistId?: number
  episode?: number
  episodeCount?: number
  exclusions?: string[]
  resolution?: string
  titles: string[]
}

export type SearchFunction = (options: SearchOptions) => Promise<TorrentResult[]>
