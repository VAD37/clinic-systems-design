# Zalo Mini App Platform Reference

What is controlled by Zalo vs. what is yours.

---

## Zalo-Injected UI (You CANNOT remove these)

These elements are rendered by the Zalo app container **outside** your webview. You don't write their code — you configure them via `app-config.json` or SDK calls.

| Element | What it does | How to configure |
|---|---|---|
| **Close button (X)** | Top-right corner, closes the mini app. Always present. | Cannot be removed or styled. |
| **Navigation bar** | Native bar at the top with title + back button (if applicable). | `app-config.json` → `actionBarHidden: true` hides it. This template hides it and uses a custom header instead. |
| **Status bar** | Phone status bar (time, battery, signal). | `app-config.json` → `statusBar: "transparent"` makes it overlay your content. |
| **iOS safe area (bottom)** | Bottom padding for phones with home indicator. | `app-config.json` → `hideIOSSafeAreaBottom: true/false`. CSS: `env(safe-area-inset-bottom)` |
| **Android bottom nav bar** | Android system navigation bar. | `app-config.json` → `hideAndroidBottomNavigationBar: true/false` |
| **Loading screen** | Shown while your JS loads. | SDK: `closeLoading()` to dismiss early |
| **Permission popups** | Consent dialogs for phone number, location, camera, etc. | Triggered by SDK calls, styled by Zalo. |

### app-config.json options (platform-level)

```json
{
  "app": {
    "title": "Your App Name",       // shown in native nav bar (if not hidden)
    "textColor": "black",            // nav bar text color: "black" | "white"
    "statusBar": "transparent",      // "transparent" | "normal"
    "actionBarHidden": true,         // hide native nav bar (use custom header)
    "hideIOSSafeAreaBottom": true,    // hide iOS bottom safe area padding
    "hideAndroidBottomNavigationBar": false
  },
  "template": {
    "oaID": "your-oa-id"            // OA for chat integration
  }
}
```

---

## zmp-sdk — Platform API Functions

These are the JS APIs to interact with the Zalo platform. Import from `"zmp-sdk"`.

### User & Auth
| Function | Purpose | Returns |
|---|---|---|
| `getUserInfo()` | Get user's display name + avatar | `{ userInfo: { name, avatar } }` |
| `getUserID()` | Get Zalo user ID | `{ userID: string }` |
| `getPhoneNumber()` | Request phone number (shows consent popup) | `{ token: string }` — exchange server-side for actual number |
| `getAccessToken()` | Get access token for API calls | `{ accessToken: string }` |
| `getIDToken()` | Get ID token (JWT) | token string |
| `authorize()` | Request permissions (scope-based) | auth result |
| `login()` | Login flow | login result |
| `getSetting()` | Check what permissions user has granted | settings object |

### Navigation & App Lifecycle
| Function | Purpose |
|---|---|
| `closeApp()` | Close the mini app |
| `minimizeApp()` | Minimize to background |
| `openMiniApp()` | Open another mini app |
| `openWebview()` | Open a URL in Zalo's webview |
| `openOutApp()` | Open external browser |
| `closeLoading()` | Dismiss the loading screen |
| `configAppView()` | Configure app view settings at runtime |
| `setNavigationBarTitle()` | Change native nav bar title |
| `setNavigationBarColor()` | Change native nav bar color |
| `setNavigationBarLeftButton()` | Customize native nav bar left button |
| `setStatusBar()` | Change status bar style |
| `getRouteParams()` | Get params passed when mini app was opened |

### Social & Communication
| Function | Purpose |
|---|---|
| `openChat()` | Open chat with a Zalo OA |
| `openProfile()` | Open a Zalo user's profile |
| `openProfilePicker()` | Pick contacts from Zalo friends list |
| `followOA()` / `unfollowOA()` | Follow/unfollow an Official Account |
| `openShareSheet()` | Native share dialog |
| `openPostFeed()` | Post to Zalo feed |
| `interactOA()` | Send a message to OA on behalf of user |
| `openPhone()` / `openSMS()` | Trigger phone call / SMS |

### Media & Files
| Function | Purpose |
|---|---|
| `chooseImage()` | Pick images from gallery or camera |
| `openMediaPicker()` | Pick photos/videos |
| `saveImageToGallery()` | Save image to phone gallery |
| `saveVideoToGallery()` | Save video to phone gallery |
| `downloadFile()` | Download a file |
| `openDocument()` | Open a document (PDF, etc.) |
| `scanQRCode()` | Open QR scanner |

### Device & System
| Function | Purpose |
|---|---|
| `getDeviceInfo()` | Device model, OS, screen size |
| `getDeviceId()` | Unique device identifier |
| `getSystemInfo()` | Full system info |
| `getLocation()` | GPS location (requires permission) |
| `getNetworkType()` | wifi/4g/none |
| `vibrate()` | Haptic feedback |
| `hideKeyboard()` | Dismiss keyboard |
| `keepScreen()` | Prevent screen from sleeping |
| `scanNFC()` | NFC scanning |

### Storage
| Function | Purpose |
|---|---|
| `getStorage()` | Read from local storage |
| `setStorage()` | Write to local storage |
| `removeStorage()` | Delete from local storage |
| `clearStorage()` | Clear all storage |
| `getStorageInfo()` | Storage usage info |

### Payment
| Function | Purpose |
|---|---|
| `createOrder()` | Create a payment order |
| `selectPaymentMethod()` | Let user choose payment method |
| `checkTransaction()` | Check payment status |

### Shortcuts & Misc
| Function | Purpose |
|---|---|
| `createShortcut()` | Add app icon to home screen |
| `favoriteApp()` | Add to user's favorites |
| `getEntrySource()` | How user opened the app (QR, link, etc.) |
| `requestSendNotification()` | Request push notification permission |

---

## zmp-ui — Component Library (OPTIONAL)

These are React components from `"zmp-ui"`. All are **optional** — you can replace them with Tailwind/custom components.

| Component | Import | What it does |
|---|---|---|
| `App` | `zmp-ui/app` | App wrapper (theme provider) |
| `Avatar` | `zmp-ui/avatar` | User avatar display |
| `BottomNavigation` | `zmp-ui/bottom-navigation` | Tab bar at bottom |
| `Box` | `zmp-ui/box` | Layout container |
| `Button` | `zmp-ui/button` | Styled button |
| `Calendar` | `zmp-ui/calendar` | Date picker calendar |
| `Center` | `zmp-ui/center` | Centering wrapper |
| `Checkbox` | `zmp-ui/checkbox` | Checkbox input |
| `DatePicker` | `zmp-ui/date-picker` | Date picker |
| `Grid` | `zmp-ui/grid` | Grid layout |
| `Header` | `zmp-ui/header` | Page header |
| `Icon` | `zmp-ui/icon` | Icon set |
| `ImageViewer` | `zmp-ui/image-viewer` | Image lightbox |
| `Input` | `zmp-ui/input` | Text input / textarea |
| `List` | `zmp-ui/list` | List view |
| `Modal` | `zmp-ui/modal` | Dialog/modal |
| `Page` | `zmp-ui/page` | Page wrapper |
| `Picker` | `zmp-ui/picker` | Scroll picker |
| `Progress` | `zmp-ui/progress` | Progress bar |
| `Radio` | `zmp-ui/radio` | Radio button |
| `Select` | `zmp-ui/select` | Dropdown select |
| `Sheet` | `zmp-ui/sheet` | Bottom sheet |
| `Slider` | `zmp-ui/slider` | Range slider |
| `Spinner` | `zmp-ui/spinner` | Loading spinner |
| `Swiper` | `zmp-ui/swiper` | Carousel/swiper |
| `Switch` | `zmp-ui/switch` | Toggle switch |
| `Tabs` | `zmp-ui/tabs` | Tab navigation |
| `Text` | `zmp-ui/text` | Styled text |
| `useSnackbar` | `zmp-ui/useSnackbar` | Toast/snackbar hook |
| `useNavigate` | `zmp-ui/useNavigate` | Navigation hook (ZaUI router) |

**Stylesheet**: `import "zmp-ui/zaui.min.css"` — required if using any zmp-ui components.

---

## Required Files (Cannot Remove)

| File | Why |
|---|---|
| `app-config.json` | Zalo reads this at load time |
| `.env` with `APP_ID` | Identifies your app |
| `index.html` with `<div id="app">` | Webview entry point |
| `src/app.ts` | React mount point |
| `vite.config.mts` with `zaloMiniApp()` plugin | Build pipeline |
| `zmp-cli.json` | CLI config for `zmp start` / `zmp deploy` |
| `package.json` with `zmp-sdk` + `zmp-vite-plugin` | Platform dependencies |

## Required CSS Concepts

| CSS Variable | Purpose |
|---|---|
| `--zaui-safe-area-inset-top` | Zalo injects this for notch/status bar spacing |
| `--zaui-safe-area-inset-bottom` | Bottom safe area for home indicator |
| `env(safe-area-inset-top)` | Browser fallback for safe areas |

Use these in your layouts to avoid content being hidden behind the close button or under the phone's notch:
```css
padding-top: var(--zaui-safe-area-inset-top, env(safe-area-inset-top, 30px));
padding-bottom: var(--zaui-safe-area-inset-bottom, env(safe-area-inset-bottom, 30px));
```

---

## Routing Requirement

When running inside Zalo, the base path is `/zapps/{APP_ID}`. The router must account for this:

```ts
function getBasePath() {
  if (import.meta.env.PROD || appEnv === "TESTING" || ...) {
    return `/zapps/${window.APP_ID}`;
  }
  return window.BASE_PATH || "";
}
```

This is already handled in `src/router.tsx`.
