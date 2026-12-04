### Fixes

- Keep the offline download button's `pm-wisp` script-tag matcher intact on deployments that rename proxy terms in `pm/main.js` at deploy time, so clicking Download on `stomp.fracit.al` saves `offline.html` instead of reporting "Not available".
