// PATCH /users/me/settings shallow-merges whatever it is sent into the
// user's settings JSON, and express.json allows a 10 MB body, so a 5,000-key
// request answered 200 and the row grew without limit (THO-1115).
//
// Measured against what the clients really store (concert-map's
// useUserSettings: themeMode, weatherDetail, timelineEnabled, showPinBadges,
// reachableMode, playlistService, weeklyRecap, timeZone, homeCityId; travel-bag's
// useExportPrefs: travelExportLoadout and travelExportTrip, each with at most
// 17 columns; ThorCode's own timeZone write): 13 keys and 758 bytes of JSON at
// their longest. 50 keys and 16 KiB leave about 4x and 21x of headroom. A
// bound under real use would break saving in two apps, and concert-map's save
// toast reverts the control when the PATCH fails, so keep the room.
//
// The check runs on the merged result, not on the request: many small PATCHes
// would otherwise grow the blob past any bound. Size is UTF-8 bytes, not
// .length, because an emoji is 2 UTF-16 units but 4 bytes in the column.
const USER_SETTINGS_MAX_KEYS = 50;
const USER_SETTINGS_MAX_BYTES = 16384;

function userSettingsLimitProblem(merged) {
  if (Object.keys(merged).length > USER_SETTINGS_MAX_KEYS) {
    return `settings can hold at most ${USER_SETTINGS_MAX_KEYS} keys`;
  }
  if (Buffer.byteLength(JSON.stringify(merged), 'utf8') > USER_SETTINGS_MAX_BYTES) {
    return 'settings can be at most 16 KB';
  }
  return null;
}

module.exports = { USER_SETTINGS_MAX_KEYS, USER_SETTINGS_MAX_BYTES, userSettingsLimitProblem };
