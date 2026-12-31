import {
  queryOptions,
  useMutation,
  useQueryClient,
} from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api/client";
import { unwrap } from "./error";
import { queryKeys } from "./keys";

/** What this browser can do about push notifications right now. */
type PushState =
  | "unsupported"
  /** iPhone and iPad: only an app on the Home Screen gets push. */
  | "needs-install"
  | "blocked"
  | "off"
  | "on";

function isAppleMobile(): boolean {
  // iPadOS says it's a Mac, but no Mac has a touch screen.
  return (
    /iPhone|iPad/.test(navigator.userAgent) ||
    (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)
  );
}

async function currentSubscription(): Promise<PushSubscription | null> {
  if (!("serviceWorker" in navigator)) return null;
  const registration = await navigator.serviceWorker.getRegistration("/");
  return (await registration?.pushManager?.getSubscription()) ?? null;
}

async function readPushState(): Promise<PushState> {
  const installed = window.matchMedia("(display-mode: standalone)").matches;
  if (isAppleMobile() && !installed) return "needs-install";
  if (
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    return "unsupported";
  }
  if (Notification.permission === "denied") return "blocked";
  return (await currentSubscription()) ? "on" : "off";
}

export function pushStateQuery() {
  return queryOptions({
    queryKey: queryKeys.push.device,
    queryFn: readPushState,
  });
}

async function saveSubscription(subscription: PushSubscription) {
  const { endpoint, keys } = subscription.toJSON();
  if (!endpoint || !keys?.p256dh || !keys.auth) {
    throw new Error("The browser returned an incomplete subscription");
  }
  unwrap(
    await api.api.push.subscriptions.post({
      endpoint,
      keys: { p256dh: keys.p256dh, auth: keys.auth },
    }),
    "Failed to turn on notifications",
  );
}

/** Must run from a click: browsers only ask for the permission then. */
export function useEnablePush() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      if ((await Notification.requestPermission()) !== "granted") {
        throw new Error("Your browser didn't allow notifications");
      }
      await navigator.serviceWorker.register("/sw.js");
      const registration = await navigator.serviceWorker.ready;
      const { publicKey }: { publicKey: string } = unwrap(
        await api.api.push.key.get(),
        "Failed to turn on notifications",
      );
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: publicKey,
      });
      try {
        await saveSubscription(subscription);
      } catch (error) {
        await subscription.unsubscribe();
        throw error;
      }
    },
    onSuccess: () => toast.success("Notifications are on for this device"),
    onError: (error) => toast.error(error.message),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.push.device }),
  });
}

/** Stop pushes to this browser and clear what it already shows. The local
 * half runs even when the server can't be reached. */
async function removeDevice(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  const registration = await navigator.serviceWorker.getRegistration("/");
  for (const notification of (await registration?.getNotifications()) ?? []) {
    notification.close();
  }
  const subscription = await currentSubscription();
  if (!subscription) return;
  const { endpoint } = subscription;
  await subscription.unsubscribe().catch(() => false);
  unwrap(
    await api.api.push.subscriptions.delete({ endpoint }),
    "Failed to forget this device",
  );
}

export function useDisablePush() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: removeDevice,
    onSuccess: () => toast.success("Notifications are off for this device"),
    onError: (error) => toast.error(error.message),
    onSettled: () =>
      queryClient.invalidateQueries({ queryKey: queryKeys.push.device }),
  });
}

/** Before the session cookie goes: the server call needs it. Never keeps
 * someone signed in, whatever fails. */
export async function removeDeviceForLogout(): Promise<void> {
  await Promise.race([
    removeDevice().catch(() => undefined),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}

/** A device already on belongs to whoever is signed in now: a session that
 * expired never went through the logout. */
export async function syncDevice(): Promise<void> {
  const subscription = await currentSubscription();
  if (subscription) await saveSubscription(subscription);
}
