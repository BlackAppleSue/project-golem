// In production (same-origin), use relative URLs (empty string).
// In dev mode, override via NEXT_PUBLIC_API_URL=http://localhost:3001 in .env.local.
const API_BASE = process.env.NEXT_PUBLIC_API_URL || "";

export function apiUrl(path: string): string {
    return `${API_BASE}${path}`;
}
