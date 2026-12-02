# -----------------------------------------------------------------------------
# WebSocket routes for real-time communication, notifications, and live updates.
# -----------------------------------------------------------------------------

import asyncio
import json
import logging
from collections import defaultdict
from typing import Any

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from sqlalchemy import select
from starlette.websockets import WebSocketState

from app.core.database import async_session_factory
from app.core.security import decode_token
from app.models import Application, Conversation, Interview, User

logger = logging.getLogger(__name__)

router = APIRouter(prefix="/ws", tags=["websockets"])


async def safe_send(websocket: WebSocket, data: dict[str, Any]) -> bool:
    """Send JSON only while both sides of the WebSocket are connected."""
    if (
        websocket.client_state != WebSocketState.CONNECTED
        or websocket.application_state != WebSocketState.CONNECTED
    ):
        return False
    try:
        await websocket.send_json(data)
    except (WebSocketDisconnect, RuntimeError):
        return False
    return True


class ConnectionManager:
    def __init__(self):
        # Map user_id -> set of active WebSockets
        """Initialize the in-memory user and video-interview connection registries."""
        self.active_user_connections: dict[int, set[WebSocket]] = defaultdict(set)
        # Map interview_id -> set of active WebSockets for WebRTC signaling
        self.video_rooms: dict[int, set[WebSocket]] = defaultdict(set)

    async def connect_user(
        self, user_id: int, websocket: WebSocket, *, accepted: bool = False
    ):
        """Accept and register a user socket, then broadcast updated presence."""
        if not accepted:
            await websocket.accept()
        self.active_user_connections[user_id].add(websocket)
        logger.info("User %s connected to chat WebSocket. Total connections: %s", user_id, len(self.active_user_connections[user_id]))
        # Broadcast presence
        await self.broadcast_presence()

    def disconnect_user(self, user_id: int, websocket: WebSocket):
        """Remove a user chat socket and broadcast offline presence when their final socket closes."""
        sockets = self.active_user_connections.get(user_id)
        if sockets and websocket in sockets:
            sockets.remove(websocket)
            if not sockets:
                del self.active_user_connections[user_id]
        logger.info("User %s disconnected from chat WebSocket.", user_id)

    def is_online(self, user_id: int) -> bool:
        """Return whether the user currently has at least one active chat socket."""
        return user_id in self.active_user_connections and len(self.active_user_connections[user_id]) > 0

    def get_online_user_ids(self) -> list[int]:
        """Return identifiers for users with active chat sockets."""
        return list(self.active_user_connections.keys())

    async def send_personal_message(self, user_id: int, data: dict[str, Any]):
        """Send a JSON payload to every active socket for a user, pruning disconnected sockets."""
        sockets = self.active_user_connections.get(user_id, set()).copy()
        for socket in sockets:
            if not await safe_send(socket, data):
                self.disconnect_user(user_id, socket)

    async def broadcast_presence(self):
        """Send the current online-user list to all connected chat users."""
        online_users = self.get_online_user_ids()
        msg = {"type": "presence_update", "online_users": online_users}
        for uid in self.get_online_user_ids():
            await self.send_personal_message(uid, msg)

    async def connect_video(self, interview_id: int, websocket: WebSocket):
        """Accept and register a participant socket for a video-interview room."""
        await websocket.accept()
        self.video_rooms[interview_id].add(websocket)
        # Notify room peers
        for peer in self.video_rooms[interview_id].copy():
            if peer != websocket:
                if not await safe_send(peer, {"type": "peer_joined"}):
                    self.disconnect_video(interview_id, peer)

    def disconnect_video(self, interview_id: int, websocket: WebSocket):
        """Remove a video-room socket and delete the room entry when no peers remain."""
        peers = self.video_rooms.get(interview_id)
        if peers and websocket in peers:
            peers.remove(websocket)
            if not peers:
                del self.video_rooms[interview_id]


manager = ConnectionManager()


async def _authenticated_user(
    websocket: WebSocket, token: str | None = None
) -> int | None:
    """Resolve an active database user from a WebSocket access token."""
    token = token or websocket.query_params.get("token")
    if not token:
        return None
    try:
        payload = decode_token(token)
        if payload.get("type") != "access" or not payload.get("sub"):
            return None
        user_id = int(payload["sub"])
    except (TypeError, ValueError):
        return None

    async with async_session_factory() as db:
        row = await db.execute(
            select(User.id, User.is_active).where(User.id == user_id)
        )
        authenticated_user = row.one_or_none()
    if authenticated_user is None or not authenticated_user.is_active:
        return None
    return authenticated_user.id


async def notify_user(user_id: int, notification_data: dict[str, Any]) -> None:
    """Helper to dispatch real-time notifications to a connected user WebSocket."""
    try:
        await manager.send_personal_message(
            user_id,
            {
                "type": "notification_created",
                "notification": notification_data,
            },
        )
    except Exception as exc:
        logger.warning("Failed to broadcast real-time notification to user %s: %s", user_id, exc)



@router.websocket("/chat/{user_id}")
async def websocket_chat_endpoint(websocket: WebSocket, user_id: int):
    """Authenticate the requested user and manage their chat socket."""
    authenticated_user_id: int | None = None
    try:
        await websocket.accept()
        raw_auth_message = await asyncio.wait_for(websocket.receive_text(), timeout=10)
        auth_message = json.loads(raw_auth_message)
        if not isinstance(auth_message, dict) or auth_message.get("type") != "authenticate":
            await websocket.close(code=4401)
            return
        token = auth_message.get("token")
        if not isinstance(token, str):
            await websocket.close(code=4401)
            return
        authenticated_user_id = await _authenticated_user(websocket, token)
        if authenticated_user_id is None:
            await websocket.close(code=4401)
            return
        if authenticated_user_id != user_id:
            await websocket.close(code=4403)
            return

        if not await safe_send(websocket, {"type": "authenticated"}):
            return
        await manager.connect_user(authenticated_user_id, websocket, accepted=True)
        while True:
            raw_text = await websocket.receive_text()
            try:
                data = json.loads(raw_text)
                msg_type = data.get("type")

                # Handle typing indicator
                if msg_type == "typing":
                    try:
                        conversation_id = int(data.get("conversation_id"))
                    except (TypeError, ValueError):
                        continue
                    async with async_session_factory() as db:
                        conversation = await db.scalar(
                            select(Conversation).where(Conversation.id == conversation_id)
                        )
                    if conversation and authenticated_user_id in {
                        conversation.student_id,
                        conversation.company_id,
                    }:
                        recipient_id = (
                            conversation.company_id
                            if authenticated_user_id == conversation.student_id
                            else conversation.student_id
                        )
                        await manager.send_personal_message(
                            recipient_id,
                            {
                                "type": "typing",
                                "sender_id": authenticated_user_id,
                                "conversation_id": conversation_id,
                                "is_typing": data.get("is_typing", False),
                            },
                        )

                # Echo back status or ping/pong
                elif msg_type == "ping":
                    if not await safe_send(websocket, {"type": "pong"}):
                        return

            except json.JSONDecodeError:
                pass
    except WebSocketDisconnect:
        pass
    except TimeoutError:
        if websocket.application_state == WebSocketState.CONNECTED:
            await websocket.close(code=4401)
    except Exception as exc:
        logger.warning("WebSocket error for user %s: %s", authenticated_user_id, exc)
    finally:
        if authenticated_user_id is not None:
            manager.disconnect_user(authenticated_user_id, websocket)
            await manager.broadcast_presence()


@router.websocket("/video-signal/{interview_id}")
async def websocket_video_signal_endpoint(websocket: WebSocket, interview_id: int):
    """Authenticate an interview participant and relay signaling messages within the authorized video room."""
    authenticated_user_id = await _authenticated_user(websocket)
    if authenticated_user_id is None:
        await websocket.close(code=4401)
        return

    async with async_session_factory() as db:
        interview = await db.scalar(select(Interview).where(Interview.id == interview_id))
        application = (
            await db.scalar(select(Application).where(Application.id == interview.application_id))
            if interview
            else None
        )
    if (
        interview is None
        or application is None
        or authenticated_user_id not in {application.student_id, interview.scheduled_by}
    ):
        await websocket.close(code=4403)
        return

    await manager.connect_video(interview_id, websocket)
    try:
        while True:
            data = await websocket.receive_json()
            if not isinstance(data, dict):
                continue
            data = {**data, "sender_id": authenticated_user_id}
            # Broadcast signaling messages (offer, answer, candidate) to other peers in room
            for peer in manager.video_rooms.get(interview_id, set()).copy():
                if peer != websocket:
                    if not await safe_send(peer, data):
                        manager.disconnect_video(interview_id, peer)
    except WebSocketDisconnect:
        manager.disconnect_video(interview_id, websocket)
        for peer in manager.video_rooms.get(interview_id, set()).copy():
            if not await safe_send(peer, {"type": "peer_left"}):
                manager.disconnect_video(interview_id, peer)
