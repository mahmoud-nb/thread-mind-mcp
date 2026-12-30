---
description: Take back the last changes ThreadMind made by itself
---

ThreadMind answers this command itself, without you. If you are reading this, its hooks are not running: tell the user that `git diff .threadmind/` shows the last changes, and `git checkout -- .threadmind/threads/` drops those that are not committed. Don't run these commands yourself.
