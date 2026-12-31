/**
 * @file
 * Song player: draws the waveform, plays the song and counts plays.
 */

((Drupal, once, WaveSurfer) => {
  // Seconds of listening that make a play.
  const PLAY_SECONDS = 30;
  // Points in a stored waveform.
  const PEAKS = 1800;
  // How strongly to separate loud from quiet when drawing. 1 is unchanged;
  // higher values make quiet passages smaller.
  const CONTRAST = 1.75;
  // Addresses of local copies of the site, whose plays Google Analytics should
  // not see.
  const LOCAL_SITE = /(^|\.)(ddev\.site|localhost|127\.0\.0\.1)$/;

  const clock = (seconds) => {
    const whole = Math.floor(seconds || 0);
    return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, '0')}`;
  };

  /**
   * Calls back once per playthrough, after enough of the song has been heard.
   *
   * Only time spent listening counts. Skipping moves the song's position far
   * but takes no time, so each step adds whichever of the two is smaller.
   */
  function watchListening(audio, onPlay) {
    let heard = 0;
    let counted = false;
    let position = 0;
    let time = 0;

    const mark = () => {
      position = audio.currentTime;
      time = performance.now();
    };
    const listen = () => {
      const moved = audio.currentTime - position;
      const passed = ((performance.now() - time) / 1000) * audio.playbackRate;
      if (moved > 0) {
        heard += Math.min(moved, passed);
      }
      mark();
      if (!counted && heard >= PLAY_SECONDS) {
        counted = true;
        onPlay();
      }
    };

    audio.addEventListener('playing', mark);
    // A different song starts from nothing.
    audio.addEventListener('emptied', () => {
      heard = 0;
      counted = false;
      mark();
    });
    audio.addEventListener('timeupdate', () => {
      if (!audio.paused) {
        listen();
      }
    });
    audio.addEventListener('pause', listen);
    audio.addEventListener('ended', () => {
      // A recording shorter than the limit counts when most of it was heard.
      if (!counted && audio.duration < PLAY_SECONDS && heard >= audio.duration * 0.9) {
        onPlay();
      }
      heard = 0;
      counted = false;
    });
  }

  /**
   * Works out a waveform and saves it for every later visitor.
   *
   * Each point is the average loudness (RMS) of its slice. The highest peak
   * would be close to maximum throughout a mastered song, which draws a block.
   */
  async function createWaveform(url, settings) {
    const response = await fetch(url);
    if (!response.ok) {
      throw new Error(`Audio request failed: ${response.status}`);
    }
    // A low sample rate keeps long songs from using too much memory.
    const context = new OfflineAudioContext(1, 1, 8000);
    const decoded = await context.decodeAudioData(await response.arrayBuffer());
    const channels = Array.from({ length: decoded.numberOfChannels }, (_, i) => decoded.getChannelData(i));
    const size = decoded.length / PEAKS;
    const peaks = Array.from({ length: PEAKS }, (_, i) => {
      const first = Math.floor(i * size);
      const last = Math.floor((i + 1) * size);
      let sum = 0;
      for (const channel of channels) {
        for (let s = first; s < last; s++) {
          sum += channel[s] ** 2;
        }
      }
      const loudness = Math.sqrt(sum / (Math.max(1, last - first) * channels.length));
      return Math.min(1, Math.round(loudness * 1000) / 1000);
    });

    const token = await (await fetch(settings.tokenUrl)).text();
    const saved = await fetch(settings.waveformUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
      body: JSON.stringify({ file: settings.file, duration: decoded.duration, peaks }),
    });
    if (!saved.ok) {
      throw new Error(`Waveform was not saved: ${saved.status}`);
    }
    return { peaks, duration: decoded.duration };
  }

  /**
   * Prepares a stored waveform for drawing.
   */
  function shape(peaks) {
    if (!peaks) {
      // A low, even line until an editor has opened the song's page.
      return [new Array(PEAKS).fill(0.1)];
    }
    const contrasted = peaks.map((peak) => peak ** CONTRAST);
    const loudest = contrasted.reduce((most, peak) => Math.max(most, peak), 0) || 1;
    return [contrasted.map((peak) => peak / loudest)];
  }

  /**
   * Waits until the browser knows how long the song is.
   */
  async function readDuration(audio) {
    if (!Number.isFinite(audio.duration)) {
      audio.preload = 'metadata';
      await new Promise((resolve) => {
        audio.addEventListener('loadedmetadata', resolve, { once: true });
        audio.load();
      });
    }
    return audio.duration;
  }

  /**
   * Tells Google Analytics about a counted play.
   *
   * Nothing is sent to Google unless the visitor allows it: until then, the
   * event only waits in the page.
   */
  function reportPlay({ title, album }) {
    if (typeof window.gtag === 'function' && !LOCAL_SITE.test(window.location.hostname)) {
      window.gtag('event', 'song_play', { song_title: title, album: album || '(none)' });
    }
  }

  /**
   * Sends a play to be counted and returns the song's new total.
   */
  async function countPlay(url) {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
      keepalive: true,
    });
    if (!response.ok) {
      throw new Error(`Play was not counted: ${response.status}`);
    }
    const { plays, counted, song } = await response.json();
    if (counted) {
      reportPlay(song);
    }
    return plays;
  }

  const formatPlays = (plays) => Drupal.formatPlural(plays, '1 play', '@count plays');

  /**
   * Replaces the browser's controls with the waveform and play button.
   */
  function connect(player, { url, peaks, duration }) {
    const find = (name) => player.querySelector(`.nazilic-player__${name}`);
    const audio = find('audio');
    const toggle = find('toggle');
    const waveform = find('waveform');
    const message = find('message');
    const current = player.querySelector('[data-current]');

    audio.controls = false;
    audio.hidden = true;
    toggle.hidden = false;
    waveform.hidden = false;
    find('time').hidden = false;

    const wavesurfer = WaveSurfer.create({
      container: waveform,
      media: audio,
      url,
      peaks: shape(peaks),
      duration,
      height: 96,
      barWidth: 2,
      barGap: 2,
      barRadius: 2,
      waveColor: 'rgba(255, 255, 255, 0.85)',
      progressColor: '#75e37f',
      // The progress color already shows the position.
      cursorWidth: 0,
      dragToSeek: true,
    });

    const showState = (playing) => {
      player.classList.toggle('is-playing', playing);
      toggle.setAttribute('aria-label', playing ? Drupal.t('Pause') : Drupal.t('Play'));
    };
    const showTime = (time) => {
      const text = clock(time);
      if (current.textContent !== text) {
        current.textContent = text;
        waveform.setAttribute('aria-valuenow', Math.floor(time));
        waveform.setAttribute('aria-valuetext', text);
      }
    };
    wavesurfer.on('play', () => showState(true));
    wavesurfer.on('pause', () => showState(false));
    wavesurfer.on('finish', () => showState(false));
    wavesurfer.on('timeupdate', showTime);
    wavesurfer.on('ready', (length) => {
      player.querySelector('[data-duration]').textContent = clock(length);
      waveform.setAttribute('aria-valuemax', Math.round(length));
    });
    wavesurfer.on('error', () => {
      message.textContent = Drupal.t('This song could not be played.');
    });

    toggle.addEventListener('click', () => wavesurfer.playPause().catch(() => {}));
    waveform.addEventListener('keydown', (event) => {
      const time = wavesurfer.getCurrentTime();
      const length = wavesurfer.getDuration();
      const target = {
        ArrowLeft: time - 5,
        ArrowDown: time - 5,
        ArrowRight: time + 5,
        ArrowUp: time + 5,
        Home: 0,
        End: length,
      }[event.key];
      if (target !== undefined) {
        event.preventDefault();
        wavesurfer.setTime(Math.max(0, Math.min(length, target)));
      }
    });
    return wavesurfer;
  }

  async function start(player) {
    const settings = JSON.parse(player.dataset.nazilicPlayer);
    const find = (name) => player.querySelector(`.nazilic-player__${name}`);
    const audio = find('audio');
    const message = find('message');
    const url = audio.querySelector('source').src;

    const showPlays = (plays) => {
      find('plays').textContent = formatPlays(plays);
    };
    fetch(settings.playsUrl)
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then(({ plays }) => showPlays(plays))
      .catch(() => {});

    watchListening(audio, () => {
      countPlay(settings.playsUrl)
        .then(showPlays)
        .catch(() => {});
    });

    let { peaks, duration } = settings;
    if (!peaks && settings.waveformUrl) {
      message.textContent = Drupal.t('Drawing the waveform…');
      try {
        ({ peaks, duration } = await createWaveform(url, settings));
        message.textContent = '';
      } catch (error) {
        console.error(error);
        message.textContent = Drupal.t('The waveform could not be created.');
      }
    }
    duration = duration || (await readDuration(audio));
    connect(player, { url, peaks, duration });
  }

  // Shared with the playlist.
  Drupal.nazilicPlayer = { connect, countPlay, formatPlays, shape, watchListening };

  Drupal.behaviors.nazilicPlayer = {
    attach(context) {
      once('nazilic-player', '[data-nazilic-player]', context).forEach((player) => {
        start(player).catch((error) => console.error(error));
      });
    },
  };
})(Drupal, once, WaveSurfer);
