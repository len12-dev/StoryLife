/*
 * Build mode.
 *  "full"  : accounts, StoryLife cloud, friends feed, WebDAV/S3 sync (web / server build)
 *  "local" : private stories saved on the device only, no network at all (first Android build)
 * The Android CI job overwrites this file with mode "local".
 */
window.STORYLIFE_CONFIG = { mode: 'full' };
