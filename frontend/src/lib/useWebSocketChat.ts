import { useCallback, useEffect, useRef, useState } from 'react'
import { getAccessTokenExpirationMs, getWebSocketBaseUrl, refreshSession } from '../api/client'
import { useAuthStore } from '../store/auth'
import { isSensitiveNotification, maskCodes, sendSystemNotification } from './notifications'

interface WebSocketMessage {
  type: string
  [key: string]: any
}

interface ChatState {
  isConnected: boolean
  onlineUsers: number[]
  typingMap: Record<number, boolean>
}

interface ChatSubscriber {
  publish: (state: ChatState) => void
  onNewMessage: (conversationId: number, message: any) => void
}

interface SharedChatConnection extends ChatState {
  userId: number
  active: boolean
  socket: WebSocket | null
  reconnectTimeout: ReturnType<typeof setTimeout> | null
  disposeTimeout: ReturnType<typeof setTimeout> | null
  reconnectAttempts: number
  reconnectNoticeShown: boolean
  refreshing: boolean
  subscribers: Set<ChatSubscriber>
}

let sharedConnection: SharedChatConnection | null = null

function publish(connection: SharedChatConnection) {
  const state = {
    isConnected: connection.isConnected,
    onlineUsers: connection.onlineUsers,
    typingMap: connection.typingMap,
  }
  connection.subscribers.forEach((subscriber) => subscriber.publish(state))
}

function scheduleReconnect(connection: SharedChatConnection, refreshFirst = false) {
  if (!connection.active) return
  if (connection.reconnectTimeout !== null) clearTimeout(connection.reconnectTimeout)
  if (!connection.reconnectNoticeShown) {
    connection.reconnectNoticeShown = true
    window.dispatchEvent(new CustomEvent('app:toast', {
      detail: { kind: 'warning', message: 'Chat connection problem, retrying...' },
    }))
  }

  const delay = Math.min(1000 * 2 ** connection.reconnectAttempts, 30000)
  connection.reconnectAttempts += 1
  connection.reconnectTimeout = setTimeout(async () => {
    connection.reconnectTimeout = null
    const currentSession = useAuthStore.getState().session
    if (!connection.active || !currentSession) return
    const expiresAt = getAccessTokenExpirationMs(currentSession)
    if (refreshFirst || (expiresAt !== null && expiresAt <= Date.now() + 30_000)) {
      try {
        await refreshSession()
      } catch {
        scheduleReconnect(connection, true)
        return
      }
    }
    if (connection.active) connect(connection)
  }, delay)
}

function connect(connection: SharedChatConnection) {
  if (!connection.active || connection.refreshing) return
  if (
    connection.socket
    && (connection.socket.readyState === WebSocket.CONNECTING
      || connection.socket.readyState === WebSocket.OPEN)
  ) return

  const currentSession = useAuthStore.getState().session
  if (!currentSession) return
  const expiresAt = getAccessTokenExpirationMs(currentSession)
  if (expiresAt !== null && expiresAt <= Date.now() + 30_000) {
    connection.refreshing = true
    void refreshSession()
      .then(() => {
        connection.refreshing = false
        if (connection.active) connect(connection)
      })
      .catch(() => {
        connection.refreshing = false
        scheduleReconnect(connection, true)
      })
    return
  }

  try {
    const socket = new WebSocket(`${getWebSocketBaseUrl()}/ws/chat/${connection.userId}`)
    connection.socket = socket

    socket.onopen = () => {
      const accessToken = useAuthStore.getState().session?.accessToken
      if (!connection.active || !accessToken) {
        socket.close()
        return
      }
      socket.send(JSON.stringify({ type: 'authenticate', token: accessToken }))
    }

    socket.onmessage = (event) => {
      try {
        const data: WebSocketMessage = JSON.parse(event.data)

        if (data.type === 'authenticated') {
          connection.reconnectAttempts = 0
          connection.reconnectNoticeShown = false
          connection.isConnected = true
          publish(connection)
        } else if (data.type === 'presence_update' && Array.isArray(data.online_users)) {
          connection.onlineUsers = data.online_users
          publish(connection)
        } else if (data.type === 'typing') {
          const conversationId = data.conversation_id
          if (conversationId) {
            connection.typingMap = {
              ...connection.typingMap,
              [conversationId]: Boolean(data.is_typing),
            }
            publish(connection)
          }
        } else if (data.type === 'new_message') {
          const conversationId = data.conversation_id
          if (conversationId) {
            connection.subscribers.forEach((subscriber) => {
              subscriber.onNewMessage(conversationId, data.message)
            })
          }
          sendSystemNotification('New Message received', {
            body: maskCodes(data.message?.body || 'You have received a new message.'),
          })
        } else if (data.type === 'notification_created') {
          if (isSensitiveNotification(data.notification || {})) return
          window.dispatchEvent(new CustomEvent('app:notification', { detail: data.notification }))
          sendSystemNotification(maskCodes(data.notification?.title || 'New Notification'), {
            body: maskCodes(data.notification?.body || ''),
          })
        }
      } catch {
        // Ignore malformed socket messages without affecting auth state.
      }
    }

    socket.onclose = (event) => {
      if (connection.socket === socket) connection.socket = null
      if (!connection.active) return
      connection.isConnected = false
      publish(connection)
      if (event.code !== 4403) scheduleReconnect(connection, event.code === 4401)
    }

    socket.onerror = () => socket.close()
  } catch {
    scheduleReconnect(connection)
  }
}

function createConnection(userId: number): SharedChatConnection {
  return {
    userId,
    active: true,
    socket: null,
    reconnectTimeout: null,
    disposeTimeout: null,
    reconnectAttempts: 0,
    reconnectNoticeShown: false,
    refreshing: false,
    subscribers: new Set(),
    isConnected: false,
    onlineUsers: [],
    typingMap: {},
  }
}

function disposeConnection(connection: SharedChatConnection) {
  connection.active = false
  if (connection.reconnectTimeout !== null) clearTimeout(connection.reconnectTimeout)
  if (connection.disposeTimeout !== null) clearTimeout(connection.disposeTimeout)
  if (connection.socket) {
    connection.socket.onclose = null
    connection.socket.close()
    connection.socket = null
  }
  if (sharedConnection === connection) sharedConnection = null
}

export function useWebSocketChat(userId?: number) {
  const isAuthenticated = useAuthStore((state) => Boolean(state.session))
  const [isConnected, setIsConnected] = useState(false)
  const [onlineUsers, setOnlineUsers] = useState<number[]>([])
  const [typingMap, setTypingMap] = useState<Record<number, boolean>>({})
  const onNewMessageRef = useRef<((conversationId: number, message: any) => void) | null>(null)

  useEffect(() => {
    if (!userId || !isAuthenticated) return

    if (sharedConnection && sharedConnection.userId !== userId) {
      disposeConnection(sharedConnection)
    }
    const connection = sharedConnection ?? (sharedConnection = createConnection(userId))
    if (connection.disposeTimeout !== null) {
      clearTimeout(connection.disposeTimeout)
      connection.disposeTimeout = null
    }

    const subscriber: ChatSubscriber = {
      publish: (state) => {
        setIsConnected(state.isConnected)
        setOnlineUsers(state.onlineUsers)
        setTypingMap(state.typingMap)
      },
      onNewMessage: (conversationId, message) => {
        onNewMessageRef.current?.(conversationId, message)
      },
    }
    connection.subscribers.add(subscriber)
    subscriber.publish(connection)
    if (!connection.socket && !connection.reconnectTimeout && !connection.refreshing) {
      connect(connection)
    }

    return () => {
      connection.subscribers.delete(subscriber)
      if (connection.subscribers.size === 0) {
        connection.disposeTimeout = setTimeout(() => {
          if (connection.subscribers.size === 0) disposeConnection(connection)
        }, 0)
      }
    }
  }, [userId, isAuthenticated])

  const sendTyping = useCallback(
    (conversationId: number, recipientId: number, isTyping: boolean) => {
      const connection = sharedConnection
      const socket = connection && connection.userId === userId ? connection.socket : null
      if (socket?.readyState === WebSocket.OPEN) {
        socket.send(
          JSON.stringify({
            type: 'typing',
            conversation_id: conversationId,
            recipient_id: recipientId,
            is_typing: isTyping,
          })
        )
      }
    },
    [userId]
  )

  const isUserOnline = useCallback(
    (partnerId: number) => onlineUsers.includes(partnerId),
    [onlineUsers]
  )

  const setOnNewMessageCallback = useCallback(
    (callback: (conversationId: number, message: any) => void) => {
      onNewMessageRef.current = callback
    },
    []
  )

  return {
    isConnected,
    onlineUsers,
    typingMap,
    sendTyping,
    isUserOnline,
    setOnNewMessageCallback,
  }
}
