#!/usr/bin/env bash
# Copyright (C) 2026 JuanenRac (Electro Hobby 3D) <electrohobby3d@gmail.com>
# GPL-3.0-or-later - see LICENSE
exec "$(cd "${ARMOR_COMMON_DIR:-$(dirname "${BASH_SOURCE[0]}")/../ARMOR-COMMON}/scripts" && pwd)/armor-project.sh" build-test "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
