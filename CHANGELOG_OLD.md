# Older changes

The README keeps the changelog of the last five versions; older entries move here.

### 0.1.6 (2026-11-25)

- (sadam6752-tech) Answers the message `help` (`common.supportedMessages.help`): AI agents such as ioBroker.pi-agent
  learn what the adapter does and which states tell what plays
- (sadam6752-tech) New tab Devices (Device Manager): a card per speaker with playing or idle, the sender and its audio
  format, the player it plays on, its volume and "End the AirPlay session"; the instance action "Find players" lists
  the players of ioBroker.assistant and ioBroker.satellite-display that are not in the table yet, one device (same
  address in both adapters) on one line
- (sadam6752-tech) A state of a player that no longer exists (e.g. a deleted satellite) is warned once in the log and
  marked on its card, instead of a warning for every write

### 0.1.5 (2026-11-18)

- (sadam6752-tech) A network outage writes one mDNS warning instead of one per packet (25 in 18 s when the router
  restarted); the repeats are counted, and one info line says when mDNS works again

Older changes: [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

### 0.1.4 (2026-11-16)

- (sadam6752-tech) The objects of a removed speaker are kept when one of its states has History, InfluxDB, SQL or
  other custom settings; the log names them, and the settings say so
- (sadam6752-tech) The README links the older changes in CHANGELOG_OLD.md

### 0.1.3 (2026-11-13)

- (sadam6752-tech) No gap of silence in the music after the process stood still for a moment (e.g. a slow start of
  ffmpeg): the packets that wait in the socket come first; this also made a test fail now and then
- (sadam6752-tech) The state `connected` of a speaker has the role `indicator` (`indicator.connected` is meant for the
  instance only); the stream choice _Auto_ is translated; the message command `listPlayers` of 0.0.x is removed
- (sadam6752-tech) A stop while the adapter is still starting no longer logs "Cannot open the HTTP port"

### 0.1.2 (2026-11-10)

- (sadam6752-tech) Preset for the tile panels of ioBroker.satellite-display: the `media.url` state fills stop,
  volume (0 … 100 %), title (48 bytes) and a FLAC 48 kHz mono stream by itself
- (sadam6752-tech) The stream is sent without chunked encoding, like an internet radio: an ESPHome player (ESP-IDF
  HTTP client) hung when it stopped the endless chunked stream; starting and switching are faster now

### 0.1.1 (2026-11-06)

- (sadam6752-tech) Fixed ports are declared in the used resources registry of js-controller 8

### 0.1.0 (2026-11-06)

- (sadam6752-tech) Any player that takes a URL: a row names the play URL state; presets fill stop, volume, title and
  stream for ioBroker.assistant satellites and Dune HD; rows of 0.0.x are converted once
- (sadam6752-tech) The admin offers every writable state with role media.url
- (sadam6752-tech) MP3 streams work (ffmpeg refused the sample format), sent like an internet radio without ID3 tag
- (sadam6752-tech) A pause keeps the stream open with silence, by default for 60 s, before the player is stopped

### 0.0.3 (2026-11-05)

- (sadam6752-tech) The display shows "AirPlay – <sender>" right away instead of the radio station that played
  before, and the track title is written again once the satellite has opened the stream

### 0.0.2 (2026-11-05)

- (sadam6752-tech) Release through the GitHub workflow with npm provenance; stricter types in the code

### 0.0.1 (2026-11-05)

- (sadam6752-tech) First version: every voice satellite of ioBroker.assistant becomes an AirPlay speaker for iPhone,
  iPad and Mac

Older changes are in [CHANGELOG_OLD.md](CHANGELOG_OLD.md).
