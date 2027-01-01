/**
 * Client-side utility for interacting with the Admin Backend API (localhost:5000)
 */

const API_BASE_URL = process.env.NEXT_PUBLIC_ADMIN_API_URL || "http://localhost:5000";

export async function adminFetch(endpoint: string, options: RequestInit = {}) {
    const token = typeof window !== "undefined" ? localStorage.getItem("admin_token") : null;

    const headers = {
        "Content-Type": "application/json",
        ...(token ? { "Authorization": `Bearer ${token}` } : {}),
        ...options.headers,
    };

    // A free Render backend sleeps when idle and needs up to ~60 seconds to wake up,
    // so we retry a few times before giving up.
    let response: Response | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
        try {
            response = await fetch(`${API_BASE_URL}${endpoint}`, {
                ...options,
                headers,
            });
            break;
        } catch {
            if (attempt < 3) await new Promise((r) => setTimeout(r, 6000));
        }
    }
    if (!response) {
        const error = new Error(
            `Cannot reach the admin server at ${API_BASE_URL}. If it is hosted on Render's free plan it may be waking up — wait a minute and refresh. Otherwise check that the backend is running.`
        );
        (error as any).status = 0;
        throw error;
    }

    let data: any = {};
    try {
        data = await response.json();
    } catch {
        data = {};
    }

    if (response.status === 401) {
        if (typeof window !== "undefined") {
            localStorage.removeItem("admin_token");
        }
    }

    if (!response.ok) {
        const error = new Error(data.message || "Something went wrong with the Admin API");
        (error as any).status = response.status;
        throw error;
    }

    return data;
}

export function setAdminToken(token: string) {
    if (typeof window !== "undefined") {
        localStorage.setItem("admin_token", token);
    }
}

export function logoutAdmin() {
    if (typeof window !== "undefined") {
        localStorage.removeItem("admin_token");
        window.location.href = "/admin/login";
    }
}