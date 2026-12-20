const DATA_PAGE_REGEX = /data-page="([^"]+)"/
const PLAYLIST_REGEX = /url:\s*'([^']+)'/
const EXPIRES_REGEX = /'expires':\s*'(\d+)'/
const TOKEN_REGEX = /'token':\s*'([\w-]+)'/
const CAN_PLAY_FHD_REGEX = /canPlayFHD\s*=\s*(true|false)/

export default new class AnimeUnitySource {
  url = 'https://animeunity.cv'

  /** @type {Record<string, any>} */
  settings = {}

  get #baseUrl() {
    const custom = this.settings?.host || this.settings?.hosts?.[0]
    let raw = custom ? String(custom).trim() : this.url
    if (!/^https?:\/\//i.test(raw)) raw = `https://${raw}`
    raw = raw.replace(/\/+$/, '')
    // Match AnimeUnityPlugin.normalizeSiteUrl: strip www. on animeunity.cx
    return raw.replace(/^https?:\/\/www\.animeunity\.cv$/i, 'https://animeunity.cv')
  }

  get #apiHeaders() {
    return {
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest'
    }
  }

  get #preferredLanguage() {
    return (this.settings?.preferredLanguage || 'ITA').toUpperCase()
  }

  get #preferredQuality() {
    return String(this.settings?.preferredQuality || '1080')
  }

  #parseInertiaProps(html) {
    const match = html.match(DATA_PAGE_REGEX)
    if (!match) throw new Error('AnimeUnity: missing [data-page] Inertia payload')

    const decoded = match[1]
      .replace(/&quot;/g, '"')
      .replace(/&#039;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')

    return JSON.parse(decoded).props
  }

  // Pure-JS deterministic 40-char hex hash (no crypto.subtle needed over HTTP)
  #hash40(input) {
    let h1 = 0x811c9dc5
    let h2 = 0x9e3779b9
    for (let i = 0; i < input.length; i++) {
      const c = input.charCodeAt(i)
      h1 = Math.imul(h1 ^ c, 0x01000193)
      h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b)
    }
    const hex = n => (n >>> 0).toString(16).padStart(8, '0')
    return (hex(h1) + hex(h2) + hex(h1 ^ h2) + hex(h1 + h2) + hex(Math.imul(h1, 31) ^ h2)).slice(0, 40)
  }

  // Mirrors modernGet() with HTTP 429 retry handling
  async #modernGet(path) {
    const cleanPath = path.replace(/^\/+/, '')
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`${this.#baseUrl}/${cleanPath}`, { headers: this.#apiHeaders })
      if (res.status === 429 && attempt < 2) {
        const retryAfter = parseInt(res.headers.get('Retry-After') || '5', 10)
        const waitMs = Math.min(Math.max(retryAfter, 1), 15) * 1000
        await new Promise(r => setTimeout(r, waitMs))
        continue
      }
      if (!res.ok) return null
      return res.json()
    }
    return null
  }

  async #searchModern(query) {
    const json = await this.#modernGet(`api/search?q=${encodeURIComponent(query)}`)
    return json?.data || []
  }

  async #findEpisode(anime, targetEpisode) {
    let start = 1
    let total = 0

    do {
      const result = await this.#modernGet(`api/anime/${anime.id}/episodes?start=${start}`)
      if (!result) return null

      const episodes = result.episodes || []
      const found = episodes.find(
        ep => parseFloat(String(ep.number).split('-')[0]) === targetEpisode
      )
      if (found) return found

      const tabSize = result.tab_size || 120
      total = result.total || 0
      if (tabSize <= 0) break
      start += tabSize
    } while (start <= total)

    return null
  }

  // Mirrors VixCloudExtractor.getPlaylistLink()
  #buildVixCloudMasterUrl(script) {
    const playlistUrl = script.match(PLAYLIST_REGEX)?.[1]
    const expires = script.match(EXPIRES_REGEX)?.[1]
    const token = script.match(TOKEN_REGEX)?.[1]
    if (!playlistUrl || !expires || !token) return null

    const canPlayFHD = script.match(CAN_PLAY_FHD_REGEX)?.[1] === 'true'
    const params = `token=${token}&expires=${expires}`
    const basePlaylistUrl = playlistUrl.includes('?b')
      ? `${playlistUrl.replace('?b:1', '?b=1')}&${params}`
      : `${playlistUrl}?${params}`

    return canPlayFHD ? `${basePlaylistUrl}&h=1` : basePlaylistUrl
  }

  async #parseHlsVariants(masterUrl) {
    try {
      const res = await fetch(masterUrl, { headers: { Referer: `${this.#baseUrl}/` } })
      if (!res.ok) return []
      const lines = (await res.text()).split(/\r?\n/)
      const variants = []

      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF:')) continue
        const resMatch = lines[i].match(/RESOLUTION=\d+x(\d+)/)
        const nextLine = lines[i + 1]?.trim()
        if (!nextLine || nextLine.startsWith('#')) continue

        variants.push({
          quality: resMatch ? `${resMatch[1]}p` : 'Auto',
          url: new URL(nextLine, masterUrl).toString()
        })
      }
      return variants
    } catch {
      return []
    }
  }

  async #extractStreams(anime, video, requestedResolution) {
    const pageRes = await fetch(`${this.#baseUrl}/anime/${anime.id}-${anime.slug}/${video.id}`)
    if (!pageRes.ok) return []

    const { embedUrl } = this.#parseInertiaProps(await pageRes.text())
    if (!embedUrl) return []

    const iframeRes = await fetch(embedUrl, {
      headers: {
        Accept: '*/*',
        Referer: `${this.#baseUrl}/`
      }
    })
    if (!iframeRes.ok) return []

    const html = await iframeRes.text()
    const scriptMatch = html.match(/<script[^>]*>([\s\S]*?masterPlaylist[\s\S]*?)<\/script>/)
    if (!scriptMatch) return []

    const script = scriptMatch[1].replace(/\n/g, '\t')
    const masterPlUrl = this.#buildVixCloudMasterUrl(script)
    if (!masterPlUrl) return []

    const variants = await this.#parseHlsVariants(masterPlUrl)
    const lang = String(video.language || 'JPN').toUpperCase()
    const targetRes = requestedResolution || this.#preferredQuality

    const streams = variants.length
      ? variants.map(v => ({ quality: v.quality, url: v.url, lang }))
      : [{ quality: `${targetRes}p`, url: masterPlUrl, lang }]

    return streams.sort((a, b) => {
      const aPref = a.quality.startsWith(`${targetRes}p`) ? 1 : 0
      const bPref = b.quality.startsWith(`${targetRes}p`) ? 1 : 0
      if (aPref !== bPref) return bPref - aPref
      return (parseInt(b.quality, 10) || 0) - (parseInt(a.quality, 10) || 0)
    })
  }

  async #query(searchType, { titles = [], resolution, episode = 1 }) {
    if (!titles.length) return []

    const normalizedTargets = titles.map(t => t.toLowerCase().trim())
    let candidates = []

    for (const title of titles) {
      const results = await this.#searchModern(title)
      if (results.length) {
        candidates = searchType === 'movie'
          ? results.filter(a => a.type === 'movie')
          : results
        if (candidates.length) break
      }
    }
    if (!candidates.length) return []

    const matchesTitle = a => {
      const names = [a.title, a.title_it, a.title_eng].filter(Boolean).map(n => n.toLowerCase().trim())
      return names.some(n => normalizedTargets.includes(n))
    }

    const bestMatch = candidates.find(matchesTitle) || candidates[0]
    const isExactMatch = matchesTitle(bestMatch)
    if (this.settings?.strictMatching && !isExactMatch) return []

    const ep = await this.#findEpisode(bestMatch, searchType === 'movie' ? 1 : episode)
    const visibleVideos = (ep?.videos || []).filter(v => !v.is_hidden)
    if (!visibleVideos.length) return []

    const prefLang = this.#preferredLanguage
    const sortedVideos = [...visibleVideos].sort((a, b) => {
      const aMatch = String(a.language).toUpperCase() === prefLang ? 1 : 0
      const bMatch = String(b.language).toUpperCase() === prefLang ? 1 : 0
      return bMatch - aMatch
    })

    const displayTitle = bestMatch.title_it || bestMatch.title
    const epLabel = searchType === 'movie' ? '' : ` - ${String(ep.number).padStart(2, '0')}`
    const results = []

    for (const video of sortedVideos) {
      const streams = await this.#extractStreams(bestMatch, video, resolution)
      for (const stream of streams) {
        results.push({
          title: `[AnimeUnity] ${displayTitle}${epLabel} (${stream.quality}) [${stream.lang}]`,
          link: stream.url,
          seeders: 1,
          leechers: 0,
          downloads: 0,
          hash: this.#hash40(`animeunity:${bestMatch.id}:${video.id}:${stream.quality}`),
          size: 0,
          accuracy: isExactMatch ? 'high' : 'medium',
          type: undefined,
          date: new Date()
        })
      }
    }

    return results
  }

  async single({ resolution, titles, episode }) {
    return this.#query('single', { titles, resolution, episode })
  }

  async batch() {
    return []
  }

  async movie({ resolution, titles }) {
    return this.#query('movie', { titles, resolution })
  }

  async validate() {
    try {
      const res = await fetch(`${this.#baseUrl}/api/search?q=one`, { headers: this.#apiHeaders })
      return res.ok
    } catch {
      return false
    }
  }
}()
