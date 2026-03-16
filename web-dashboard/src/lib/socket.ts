import { io } from "socket.io-client";

// In production (same-origin), use relative URL (empty string = auto-detect).
// In dev mode, override via NEXT_PUBLIC_SOCKET_URL=http://localhost:3001 in .env.local.
const SOCKET_URL = process.env.NEXT_PUBLIC_SOCKET_URL || "";

export const socket = io(SOCKET_URL, {
    autoConnect: true,
});
