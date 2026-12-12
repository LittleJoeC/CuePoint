import { EventEmitter } from 'events';
import { PlayerLayerState, PlayerStatus, ServiceMessage } from '../types';
import { PlayerMessageQueue } from './PlayerMessageQueue';
import { StateData, StateMap } from '../services';
import type { Logger } from '../types/logger';
import { noopLogger } from '../types/logger';

export declare interface Player {
  on(event: 'trackLoaded', listener: (status: PlayerStatus) => void): this;
  on(event: 'stateChanged', listener: (status: PlayerStatus) => void): this;
  on(event: 'nowPlaying', listener: (status: PlayerStatus) => void): this;
}

//////////////////////////////////////////////////////////////////////////////

interface PlayerOptions {
  stateMap: StateMap;
  address: string,
  port: number;
  deviceId: string;
  logger?: Logger;
}

interface SourceAndTrackPath {
  source: string;
  trackPath: string;
  trackPathAbsolute: string;
}

/**
 * A player represents a device on the StageLinq network.
 *
 * A player on the network may have up to 4 decks (or "layers" as they're
 * called on the harware). A player may also be given a player number.
 *
 * If you're using a Denon Prime Go/2/4 then you should only get one number.
 * If you're using a Denon SC5000/SC6000 then you assign the numbers in the
 * Denon's settings screen.
 *
 * Master tempo and master status only apply if you are using SC5000/SC6000
 * and if they're both on the network.
 *
 * A queue is used to group all the incoming messages from StageLinq to give us
 * a single updated PlayerStatus object.
 */
export class Player extends EventEmitter {

  private player: number = 0;       // Player number as reported by the device.
  private address: string;          // IP address
  private port: number;             // Port
  private masterTempo: number = 0;  // Current master tempo BPM
  private masterStatus: boolean = false;  // If this device has the master tempo
  private decks: Map<string, PlayerLayerState> = new Map();
  // A false load flag can precede a same-path reload. Keep the candidate
  // privately, never as the visible identity of an unloaded deck.
  private reloadPaths = new Map<string, string>();
  private queue: {[layer: string]: PlayerMessageQueue} = {};
  private deviceId: string;
  private logger: Logger;

  /**
   * Initialize a player device.
   *
   * @param networkDevice Network device
   * @param stateMap Statemap service
   */
  constructor(options: PlayerOptions) {
    super();
    this.logger = options.logger ?? noopLogger;
    options.stateMap.on('message', this.messageHandler.bind(this));
    this.address = options.address;
    this.port = options.port;
    this.deviceId = options.deviceId;
    this.queue = {
      A: new PlayerMessageQueue('A').onOrderedDataReady(this.handleUpdate.bind(this)),
      B: new PlayerMessageQueue('B').onOrderedDataReady(this.handleUpdate.bind(this)),
      C: new PlayerMessageQueue('C').onOrderedDataReady(this.handleUpdate.bind(this)),
      D: new PlayerMessageQueue('D').onOrderedDataReady(this.handleUpdate.bind(this)),
    };
  }

  /**
   * Parse the state data and push it into the update queue.
   *
   * @param data State data from Denon.
   * @returns
   */
  private messageHandler(data: ServiceMessage<StateData>) {
    const message = data.message
    if (!message.json) return;
    const name = message.name;
    const json = message.json as any;

    if (/Client\/Preferences\/Player$/.test(name)) {
      this.player = parseInt(json.string);
      return;
    }
    if (/Engine\/Master\/MasterTempo/.test(name)) {
      this.masterTempo = json.value;
      return;
    }
    if (/Engine\/Sync\/Network\/MasterStatus/.test(name)) {
      this.masterStatus = json.state;
      return;
    }

    const split = message.name.split('/');

    const deck =
      (/PlayerJogColor[A-D]$/.test(name)) ? split[3].replace('PlayerJogColor', '')
      : (/Engine\/Deck\d\//.test(name)) ? this.deckNumberToLayer(split[2])
      : null;

    const cueData =
        (/PlayState$/.test(name)) ? { playState: json.state }
      : (/Track\/TrackNetworkPath$/.test(name)) ? {
          trackNetworkPath: json.string,
          source: this.getSourceAndTrackPath(json.string).source,
          trackPath: this.getSourceAndTrackPath(json.string).trackPath,
          trackPathAbsolute: this.getSourceAndTrackPath(json.string).trackPathAbsolute
        }
      : (/Track\/SongLoaded$/.test(name)) ? { songLoaded: json.state }
      : (/Track\/SongName$/.test(name)) ? { title: json.string }
      : (/Track\/ArtistName$/.test(name)) ? { artist: json.string }
      : (/Track\/TrackData$/.test(name)) ? { hasTrackData: json.state }
      : (/Track\/TrackName$/.test(name)) ? { fileLocation: json.string }
      : (/Track\/Genre$/.test(name)) ? { genre: json.string }
      : (/Track\/CurrentKey$/.test(name)) ? { key: json.string }
      : (/Track\/TrackLength$/.test(name)) ? { trackLength: json.value }
      : (/Track\/TrackUri$/.test(name)) ? { trackUri: json.string }
      : (/CurrentBPM$/.test(name)) ? { currentBpm: json.value }
      : (/ExternalMixerVolume$/.test(name)) ? { externalMixerVolume: json.value }
      : (/Play$/.test(name)) ? { play: json.state }
      : (/PlayerJogColor[A-D]$/.test(name)) ? { jogColor: json.color }
      : null;

    if (cueData && deck) {
      this.queue[deck].push({ layer: deck, ...cueData });
    }
  }

  /**
   * A track boundary must drop the previous track's metadata and transport.
   * Mixer controls and deck color are not track-specific.
   */
  private withoutTrack(state: PlayerLayerState): PlayerLayerState {
    return { layer: state.layer, externalMixerVolume: state.externalMixerVolume, jogColor: state.jogColor };
  }

  /**
   * Interpret track transitions in arrival order, including those that span
   * queue windows. Keep the existing batched callback cadence.
   */
  private handleUpdate(data: PlayerLayerState, observations: readonly PlayerLayerState[]) {
    this.logger.debug(`data: ${JSON.stringify(data, null, 2)}`);

    const layer = data.layer;
    const previousState = this.decks.get(layer);
    const wasPlaying = previousState?.playState === true;
    let result: PlayerLayerState = previousState ?? { layer };
    let confirmedThisBatch = false;
    // Preserve the established positive-before-path ordering within one
    // batch, but never carry an unassociated positive flag into a later one.
    let positiveBeforePath = false;
    const pathFields = (path: string) => ({
      trackNetworkPath: path, ...this.getSourceAndTrackPath(path)
    });

    for (const observation of observations) {
      if (typeof observation.trackNetworkPath === 'string') {
        const path = observation.trackNetworkPath;
        if (path === '' || path !== result.trackNetworkPath) {
          this.reloadPaths.delete(layer);
          const confirmed: boolean = path !== '' && positiveBeforePath;
          result = {
            ...this.withoutTrack(result), ...pathFields(path),
            songLoaded: confirmed ? true : path === '' ? false : undefined
          };
          confirmedThisBatch = confirmed;
        }
        positiveBeforePath = false;
        continue;
      }

      if (typeof observation.songLoaded === 'boolean') {
        if (!observation.songLoaded) {
          if (result.songLoaded !== false) {
            const path = result.trackNetworkPath ?? '';
            if (result.songLoaded === true && path !== '') {
              this.reloadPaths.set(layer, path);
              result = { ...this.withoutTrack(result), ...pathFields(''), songLoaded: false };
            } else {
              // A different incoming path may precede the outgoing unload.
              // Preserve that candidate, not the outgoing track metadata.
              result = { ...this.withoutTrack(result), ...pathFields(path), songLoaded: false };
            }
          }
          confirmedThisBatch = false;
          positiveBeforePath = false;
        } else {
          const alreadyConfirmed = result.songLoaded === true && !!result.trackNetworkPath;
          const reload = this.reloadPaths.get(layer);
          if (!result.trackNetworkPath && reload) {
            result = { ...result, ...pathFields(reload) };
          }
          this.reloadPaths.delete(layer);
          result = { ...result, songLoaded: true };
          if (result.trackNetworkPath && !alreadyConfirmed) confirmedThisBatch = true;
          positiveBeforePath = !result.trackNetworkPath || (alreadyConfirmed && !confirmedThisBatch);
        }
        continue;
      }

      // Ordinary metadata and transport are refinements, not new loads.
      result = { ...result, ...observation };
    }

    this.decks.set(layer, result);
    const deck = `${this.player}${result.layer}`;

    const output = {
      ...result,
      deck: deck,
      player: this.player,
      layer: layer,
      address: this.address,
      port: this.port,
      masterTempo: this.masterTempo,
      masterStatus: this.masterStatus,
      deviceId: `net://${this.deviceId}`,
    };

    // We're casting here because we originally built it up piecemeal.
    const currentState = output as PlayerStatus;

    if (currentState.trackNetworkPath && currentState.trackNetworkPath.startsWith('net:')) {
      const pathParts = currentState.trackNetworkPath.split('net://')[1].split('/', 2);
      currentState.dbSourceName = `net://${pathParts[0]}/${pathParts[1]}`;
      currentState.deviceId = `net://${pathParts[0]}`;
    } else if (!currentState.source || /Unknown/.test(currentState.source)) {
      // Tracks from streaming sources won't be in the database.
      currentState.dbSourceName = '';
    } else {
      currentState.dbSourceName = `net://${this.deviceId}/${currentState.source}`;
    }

    // Only emit the current confirmed load, never an intermediate load
    // superseded by a newer path/unload in the same queue window.
    if (confirmedThisBatch && currentState.songLoaded === true && currentState.trackNetworkPath)
      this.emit('trackLoaded', currentState);

    // A pending or unloaded identity cannot initiate playback. Metadata,
    // fader or BPM refinements must not duplicate the playback notification.
    const isNowPlaying = result.playState === true && result.songLoaded === true &&
      !!(currentState.trackNetworkPath || currentState.trackUri);
    const playJustStarted = isNowPlaying && !wasPlaying;
    const newTrackWhilePlaying = isNowPlaying && confirmedThisBatch;
    if (playJustStarted || newTrackWhilePlaying)
      this.emit('nowPlaying', currentState);

    // Emit that the state has changed.
    this.emit('stateChanged', currentState);
  }

  private deckNumberToLayer(deck: string) {
    const index = parseInt(deck.replace('Deck', '')) - 1;
    return 'ABCD'[index];
  }

  private getSourceAndTrackPath(p_path: string): SourceAndTrackPath {
    if (!p_path || p_path.length === 0) return { source: '', trackPath: '', trackPathAbsolute: '' };
    const parts = p_path.split('/');
    const source = parts[3];
    let trackPath = parts.slice(5).join('/');

    // Handle streaming tracks.
    if (/\(Unknown\)/.test(source)) {
      return {
        source: source.replace(':', ''),
        trackPath: `streaming://${trackPath}`,
        trackPathAbsolute: `streaming://${trackPath}`
      }
    }

    if (parts[4] !== 'Engine Library') {
      // This probably occurs with RekordBox conversions; tracks are outside Engine Library folder
      trackPath = `../${parts[4]}/${trackPath}`;
    }

    return {
      source: source,
      trackPath: trackPath,
      trackPathAbsolute: `/${source}/Engine Library/${trackPath}`
    };
  }

}