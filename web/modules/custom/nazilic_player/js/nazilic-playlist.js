/**
 * @file
 * Album playlist: plays a list of songs in one song player.
 */

((Drupal, once) => {
  // Seconds into a song after which "previous" goes back to its start.
  const RESTART_AFTER = 3;

  function start(playlist) {
    const { connect, countPlay, formatPlays, shape, watchListening } = Drupal.nazilicPlayer;
    const { tracks, playsUrl } = JSON.parse(playlist.dataset.nazilicPlaylist);
    const player = playlist.querySelector('.nazilic-player');
    const find = (name) => player.querySelector(`.nazilic-player__${name}`);
    const audio = find('audio');
    const previous = player.querySelector('[data-previous]');
    const next = player.querySelector('[data-next]');
    const rows = tracks.map((track, index) => playlist.querySelector(`[data-track="${index}"]`));
    let current = 0;

    const showPlays = (index) => {
      const { plays } = tracks[index];
      if (plays === undefined) {
        return;
      }
      rows[index].querySelector('.nazilic-playlist__plays').textContent = formatPlays(plays);
      if (index === current) {
        find('plays').textContent = formatPlays(plays);
      }
    };

    const showCurrent = () => {
      rows.forEach((row, index) => {
        row.classList.toggle('is-current', index === current);
        if (index === current) {
          row.setAttribute('aria-current', 'true');
        } else {
          row.removeAttribute('aria-current');
        }
      });
      find('title').textContent = tracks[current].title;
      find('plays').textContent = '';
      showPlays(current);
      next.disabled = current === tracks.length - 1;
    };

    // Without a stored length, the browser has to read it from the file.
    const allowPreload = () => {
      audio.preload = tracks[current].duration ? 'none' : 'metadata';
    };
    allowPreload();
    const wavesurfer = connect(player, tracks[0]);

    const play = (index) => {
      if (index !== current) {
        current = index;
        find('message').textContent = '';
        showCurrent();
        allowPreload();
        const { url, peaks, duration } = tracks[index];
        wavesurfer.load(url, shape(peaks), duration || undefined).catch(() => {});
      }
      // Phones only allow this straight after a tap or the end of a song, so it
      // can't wait for anything.
      wavesurfer.play().catch(() => {});
    };

    watchListening(audio, () => {
      const index = current;
      countPlay(tracks[index].playsUrl)
        .then((plays) => {
          tracks[index].plays = plays;
          showPlays(index);
        })
        .catch(() => {});
    });

    wavesurfer.on('finish', () => {
      if (current < tracks.length - 1) {
        play(current + 1);
      }
    });

    previous.addEventListener('click', () => {
      if (current === 0 || wavesurfer.getCurrentTime() > RESTART_AFTER) {
        wavesurfer.setTime(0);
      } else {
        play(current - 1);
      }
    });
    next.addEventListener('click', () => play(current + 1));

    rows.forEach((row, index) => {
      const button = row.querySelector('.nazilic-playlist__play');
      button.hidden = false;
      row.classList.add('is-playable');
      row.addEventListener('click', (event) => {
        if (event.target.closest('a')) {
          return;
        }
        if (index === current && wavesurfer.isPlaying()) {
          wavesurfer.pause();
        } else {
          play(index);
        }
      });
    });
    const showPlaying = (playing) => {
      playlist.classList.toggle('is-playing', playing);
      rows.forEach((row, index) => {
        const text = playing && index === current ? Drupal.t('Pause @title', { '@title': tracks[index].title }) : Drupal.t('Play @title', { '@title': tracks[index].title });
        row.querySelector('.nazilic-playlist__play').setAttribute('aria-label', text);
      });
    };
    wavesurfer.on('play', () => showPlaying(true));
    wavesurfer.on('pause', () => showPlaying(false));

    previous.hidden = false;
    next.hidden = false;
    showCurrent();

    fetch(playsUrl)
      .then((response) => (response.ok ? response.json() : Promise.reject(response.status)))
      .then(({ plays }) => {
        tracks.forEach((track, index) => {
          track.plays = track.plays ?? plays[track.id];
          showPlays(index);
        });
      })
      .catch(() => {});
  }

  Drupal.behaviors.nazilicPlaylist = {
    attach(context) {
      once('nazilic-playlist', '[data-nazilic-playlist]', context).forEach(start);
    },
  };
})(Drupal, once);
