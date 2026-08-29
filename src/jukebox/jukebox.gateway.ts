import { HttpService } from '@nestjs/axios'
import { NotFoundException, UseFilters, UsePipes, ValidationPipe } from '@nestjs/common'
import {
  ConnectedSocket,
  MessageBody,
  OnGatewayInit,
  SubscribeMessage,
  WebSocketGateway,
  WebSocketServer,
  WsException,
} from '@nestjs/websockets'
import { Server, Socket } from 'socket.io'
import { CLUBS_URL, NODE_ENV } from 'src/config'
import { NetworkService } from 'src/network/network.service'
import { TrackService } from 'src/track/track.service'
import { WSExceptionFilter } from 'src/utils/filters/ws-exception.filter'
import { JukeSessionService } from './juke-session/juke-session.service'
import { JukeboxService } from './jukebox.service'
import { PlayerAuxUpdateDto, PlayerJoinDto } from './player/dto'
import { PlayerService } from './player/player.service'
import { QueuedTrackDto } from './queue/dto'
import { QueueService } from './queue/queue.service'

@UseFilters(new WSExceptionFilter())
@WebSocketGateway({
  cors: {
    origin: '*',
  },
})
@UsePipes(new ValidationPipe({ transform: true }))
export class JukeboxGateway implements OnGatewayInit {
  @WebSocketServer() server: Server

  constructor(
    private jukeSessionService: JukeSessionService,
    private jukeboxService: JukeboxService,
    private playerService: PlayerService,
    private queueService: QueueService,
    private tracksService: TrackService,
    private httpService: HttpService,
    private networkService: NetworkService,
  ) {}

  async afterInit(server: Server) {
    server.use(async (client: Socket, next) => {
      try {
        if (NODE_ENV === 'dev') return next()

        let authToken = client.handshake.auth?.token ?? null

        const headerToken = client.handshake.headers.authorization
        if (!authToken && headerToken) {
          authToken = headerToken.split(' ')[1]
        }

        if (!authToken) {
          return next(
            this.handleConnectionRejection(
              client,
              'Connection rejected: missing auth token',
              'Authentication failed: no auth token provided.',
            ),
          )
        }

        const clubId = client.handshake.query?.club_id ?? null
        const role = client.handshake.query?.role ?? null

        if (clubId == null) {
          return next(
            this.handleConnectionRejection(
              client,
              'Connection rejected: missing jukeboxId',
              'Authorization failed: no jukeboxId provided.',
            ),
          )
        }

        if (role == null || (role !== 'admin' && role !== 'member')) {
          return next(
            this.handleConnectionRejection(
              client,
              `Connection rejected: invalid role "${role}"`,
              'Authorization failed: role must be "admin" or "member".',
            ),
          )
        }

        const clubs = (await this.networkService.sendRequest(
          authToken,
          `${CLUBS_URL}/api/v1/club/clubs/${role === 'admin' ? '?is_admin=true' : ''}`,
          'GET',
        )) as { status: number; description: string; data: { id: number; name: string }[] }

        if (clubs.status !== 200) {
          return next(
            this.handleConnectionRejection(
              client,
              `Connection rejected: failed to fetch clubs (status=${clubs.status})`,
              'Authorization failed: could not verify user clubs.',
            ),
          )
        }

        if (!!clubs.data.find((m) => m.id === parseInt(clubId as string))) {
          console.log(`[WS] Client ${client.id} authorized for club ${clubId} as ${role}`)
          client['role'] = role
          this.server.emit('hands shaked')
          return next()
        } else {
          return next(
            this.handleConnectionRejection(
              client,
              `Connection rejected: user not member of club ${clubId}`,
              'Authorization failed: you are not a member of this club.',
            ),
          )
        }
      } catch (e) {
        return next(
          this.handleConnectionRejection(
            client,
            `Unexpected error during handshake: ${e}`,
            'Authorization failed: unexpected error',
          ),
        )
      }
    })
  }

  async handleDisconnect(client: Socket) {
    if (client['role'] !== 'admin') return

    const jukeboxId = client.handshake.query?.club_id
    if (!jukeboxId) return

    try {
      await this.playerService.setIsPlaying(+jukeboxId, false)
      const playerState = await this.playerService.getPlayerState(+jukeboxId)
      this.server.to(jukeboxId.toString()).emit('player-state-update', playerState)
    } catch (err) {
      console.log(
        `[WS] Could not reset player state on disconnect for jukebox ${jukeboxId}:`,
        err.message,
      )
    }
  }

  @SubscribeMessage('player-join')
  async handlePlayerJoin(@ConnectedSocket() client: Socket, @MessageBody() payload: PlayerJoinDto) {
    if (client['role'] !== 'member' && client['role'] !== 'admin') {
      throw new WsException('You are not authorized')
    }

    const jukeboxId = payload.jukebox_id.toString()
    await client.join(jukeboxId)

    if (client['role'] === 'admin') {
      await this.playerService.syncFromSpotify(+jukeboxId)
    }

    const playerState = await this.playerService.getPlayerState(+jukeboxId)
    this.server.to(jukeboxId).emit('player-join-success', playerState)
  }

  @SubscribeMessage('player-ping')
  async handlePlayerPing(@ConnectedSocket() client: Socket) {
    if (client['role'] !== 'admin') {
      throw new WsException('You are not authorized')
    }
    console.log('Player Available')
  }

  @SubscribeMessage('player-aux-update')
  async handlePlayerAuxUpdate(
    @ConnectedSocket() client: Socket,
    @MessageBody() payload: PlayerAuxUpdateDto,
  ) {
    if (client['role'] !== 'admin') {
      throw new WsException('You are not authorized')
    }

    const { jukebox_id, action, progress, spotify_track, duration_ms } = payload
    const session = await this.jukeSessionService.maybeGetCurrentSession(jukebox_id)

    switch (action) {
      case 'played':
        await this.playerService.setIsPlaying(jukebox_id, true)
        break

      case 'paused':
        await this.playerService.setIsPlaying(jukebox_id, false)
        break

      case 'progress':
        // Pass duration_ms and session id so PlayerService can decide whether
        // to trigger next track. The threshold check + pop happens there.
        await this.playerService.setCurrentProgress(
          jukebox_id,
          progress ?? 0,
          duration_ms,
          session?.id,
          payload.timestamp,
        )
        break

      case 'changed_tracks':
        if (spotify_track && !spotify_track?.spotify_id) {
          throw new WsException('Track must have a spotify id')
        }

        if (!session) {
          if (spotify_track) {
            const track = await this.tracksService.getTrack(spotify_track.spotify_id, jukebox_id)
            await this.playerService.setCurrentSpotifyTrack(jukebox_id, track)
          }
        } else {
          // Check if the track that just started is the one we queued.
          // If so, update state to reflect the queued track — but do NOT
          // pop here, since the poller in PlayerService already did.
          let nextTrack: QueuedTrackDto | null
          try {
            nextTrack = await this.queueService.getNextTrack(session.id)
          } catch (err) {
            nextTrack =
              err instanceof NotFoundException
                ? null
                : (() => {
                    throw err
                  })()
          }

          if (nextTrack && nextTrack.track.spotify_id === spotify_track?.spotify_id) {
            // The poller already popped this and called playTrack. This changed_tracks
            // event confirms Spotify switched. Nothing to do — state was already updated.
          } else if (spotify_track) {
            // Track change came from outside the queue (manual skip, autoplay, etc.)
            const track = await this.tracksService.getTrack(spotify_track.spotify_id!, jukebox_id)
            await this.playerService.setCurrentSpotifyTrack(jukebox_id, track)
          }
        }
        break

      default:
        throw new WsException('Unknown Socket Player Action')
    }

    if (progress != null) {
      // Only update progress field here if action was not 'progress'
      // (to avoid double-writing and double-triggering)
      if (action !== 'progress') {
        await this.playerService.setCurrentProgress(
          jukebox_id,
          progress,
          undefined,
          undefined,
          payload.timestamp,
        )
      }
    }

    const playerState = await this.playerService.getPlayerState(jukebox_id)
    const result = spotify_track
      ? { ...playerState, spotify_track: { ...spotify_track } }
      : playerState
    this.server.to(jukebox_id.toString()).emit('player-state-update', result)
  }

  private handleConnectionRejection(client: Socket, loggingMessage: string, errorMessage: string) {
    console.log(`[WS] ${loggingMessage} (client ${client.id})`)
    return new Error(errorMessage)
  }
}
