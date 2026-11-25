extends Node
## Backend (autoload "Backend") for Module 1 (accounts) and cloud sync.
##
## Online: Supabase (Auth + PostgREST). Fill res://config/backend.json or let
## CI write it from the SUPABASE_URL / SUPABASE_ANON_KEY secrets.
## Offline (no config): accounts are kept on this device only, so the game
## always works, including on itch.io without a backend.

const CONFIG_PATH := "res://config/backend.json"
const LOCAL_ACCOUNTS := "user://akaun.json"
const SESSION := "user://sesi.json"  ## refresh token: stay signed in on this device
const RETRY := 10.0                    ## seconds between sync attempts while offline
const RATINGS_PENDING := "user://penilaian_tunda.json"  ## star ratings not sent yet

var url: String = ""
var anon_key: String = ""
var access_token: String = ""
var user_id: String = ""
var refresh_token: String = ""
var _push_pending: bool = false
var _push_timer: Timer
var _refresh_timer: Timer
var synced := true  ## the last progress push reached the cloud
var _session_epoch := 0  ## goes up on sign-out: late token replies are dropped
## opened from the "Lupa kata laluan" e-mail: {"token", "email"} or {"error"}
## ({} otherwise); the login screen asks for the new password
var recovery: Dictionary = {}


func _ready() -> void:
	if FileAccess.file_exists(CONFIG_PATH):
		var cfg = JSON.parse_string(FileAccess.get_file_as_string(CONFIG_PATH))
		if cfg is Dictionary:
			url = str(cfg.get("supabase_url", "")).strip_edges().trim_suffix("/")
			anon_key = str(cfg.get("supabase_anon_key", "")).strip_edges()
	_push_timer = Timer.new()
	_push_timer.one_shot = true
	_push_timer.wait_time = 3.0
	_push_timer.timeout.connect(_do_push)
	add_child(_push_timer)
	_refresh_timer = Timer.new()
	_refresh_timer.one_shot = true
	_refresh_timer.timeout.connect(_refresh)
	add_child(_refresh_timer)
	flush_ratings.call_deferred()
	recovery = _read_recovery_link()


func is_online() -> bool:
	return url != "" and anon_key != ""


func is_signed_in() -> bool:
	return access_token != ""


func mode_text() -> String:
	if is_online():
		return "Log masuk: kemajuan disimpan di awan, boleh disambung di peranti lain, dan boleh main dengan kawan."
	return "Luar talian: akaun disimpan pada peranti ini sahaja."


## what a guest gives up (login screen and the Tetamu confirm)
func guest_text() -> String:
	if is_online():
		return "Tetamu: kemajuan disimpan pada peranti ini sahaja, bukan di awan. Ia tidak boleh disambung di peranti lain, dan tambah kawan serta Arena Quiz dengan kawan perlukan akaun."
	return "Tetamu: kemajuan disimpan pada peranti ini sahaja."


# ------------------------------------------------------------------ HTTP
func _headers(auth: bool = false) -> PackedStringArray:
	var h := PackedStringArray(["Content-Type: application/json", "apikey: " + anon_key])
	if auth and access_token != "":
		h.append("Authorization: Bearer " + access_token)
	else:
		h.append("Authorization: Bearer " + anon_key)
	return h


## A phone browser pauses the game while its tab is hidden, so the hourly
## token refresh can be missed: a request the server refuses for an old
## token gets a fresh one and is sent once more.
func _request(path: String, method: int, body: Variant = null, auth: bool = false, extra: PackedStringArray = PackedStringArray()) -> Dictionary:
	var r := await _send(path, method, body, auth, extra)
	if auth and int(r.get("code", 0)) == 401 and refresh_token != "":
		if await _refresh():
			r = await _send(path, method, body, auth, extra)
	return r


func _send(path: String, method: int, body: Variant, auth: bool, extra: PackedStringArray) -> Dictionary:
	var http := HTTPRequest.new()
	http.timeout = 15.0
	# the server gzips larger replies (lists, saves). In a browser the browser
	# already unzips them and Godot unzipping again broke every list on the
	# web build, so ask for plain replies.
	http.accept_gzip = false
	add_child(http)
	var headers := _headers(auth)
	headers.append_array(extra)
	var payload := "" if body == null else JSON.stringify(body)
	var err := http.request(url + path, headers, method, payload)
	if err != OK:
		http.queue_free()
		return {"ok": false, "code": 0, "data": null}
	var res: Array = await http.request_completed
	http.queue_free()
	var code: int = res[1]
	var text: String = (res[3] as PackedByteArray).get_string_from_utf8()
	var data = null
	if text != "":
		data = JSON.parse_string(text)
	return {"ok": res[0] == HTTPRequest.RESULT_SUCCESS and code >= 200 and code < 300, "code": code, "data": data}


func _err_text(r: Dictionary, fallback: String) -> String:
	if r.get("code", 0) == 0:
		return "Tiada sambungan internet. Cuba lagi atau main sebagai tetamu."
	var d = r.get("data")
	if d is Dictionary:
		var m := str(d.get("msg", d.get("error_description", d.get("message", ""))))
		if m.to_lower().contains("banned"):
			return "Akaun disekat. Hubungi admin."
		if m.to_lower().contains("invalid login"):
			return "E-mel atau kata laluan tidak betul."
		if m.to_lower().contains("already registered"):
			return "E-mel ini sudah didaftarkan."
		if m.to_lower().contains("rate limit"):
			return "Terlalu banyak cubaan dalam masa singkat. Cuba lagi selepas sejam."
		if m.to_lower().contains("should be different"):
			return "Kata laluan baharu mesti lain daripada yang lama."
		if m.to_lower().contains("password should be"):
			return "Kata laluan terlalu pendek. Guna sekurang-kurangnya 6 aksara."
		if m.to_lower().contains("invalid") and m.to_lower().contains("email"):
			return "Alamat e-mel tidak sah."
		if m != "":
			return m
	return fallback


# ------------------------------------------------------------------ accounts (FR-AUTH-02 / 03)
## Returns {"ok": bool, "error": String, "username": String, "role": String, "avatar": String, "email": String}
func sign_up(username: String, email: String, password: String, role: String, avatar: String) -> Dictionary:
	if is_online():
		var r := await _request("/auth/v1/signup", HTTPClient.METHOD_POST, {
			"email": email, "password": password,
			"data": {"username": username, "role": role, "avatar": avatar},
		})
		if not r["ok"]:
			return {"ok": false, "error": _err_text(r, "Pendaftaran gagal.")}
		var d: Dictionary = r["data"] if r["data"] is Dictionary else {}
		if d.has("access_token"):
			_take_session(d)
			return {"ok": true, "error": "", "username": username, "role": role, "avatar": avatar, "email": email}
		# with "Confirm email" on, Supabase answers an address that already has
		# an account like a new one, but with no identities and sends no e-mail
		if d.get("identities") is Array and (d["identities"] as Array).is_empty():
			return {"ok": false, "error": "E-mel ini sudah didaftarkan. Sila log masuk, atau guna \"Lupa kata laluan?\"."}
		return {"ok": true, "error": "", "username": username, "role": role, "avatar": avatar, "email": email,
			"confirm": "Akaun dicipta. Sila sahkan e-mel anda, kemudian log masuk."}
	var accts := _local_accounts()
	var key := username.to_lower()
	if accts.has(key):
		return {"ok": false, "error": "Nama pengguna sudah digunakan pada peranti ini."}
	for a in accts.values():
		if str(a.get("email", "")).to_lower() == email.to_lower():
			return {"ok": false, "error": "E-mel ini sudah didaftarkan pada peranti ini."}
	accts[key] = {"username": username, "email": email, "hash": _hash(username, password), "role": role, "avatar": avatar}
	Game.write_json_user(LOCAL_ACCOUNTS, accts)
	return {"ok": true, "error": "", "username": username, "role": role, "avatar": avatar, "email": email}


func sign_in(login_id: String, password: String) -> Dictionary:
	if is_online():
		if not login_id.contains("@"):
			return {"ok": false, "error": "Dalam talian, sila log masuk dengan e-mel."}
		var r := await _request("/auth/v1/token?grant_type=password", HTTPClient.METHOD_POST, {"email": login_id, "password": password})
		if not r["ok"]:
			return {"ok": false, "error": _err_text(r, "Log masuk gagal.")}
		return await _signed_in(r["data"])
	var accts := _local_accounts()
	var found: Dictionary = {}
	for a in accts.values():
		if str(a.get("username", "")).to_lower() == login_id.to_lower() or str(a.get("email", "")).to_lower() == login_id.to_lower():
			found = a
	if found.is_empty():
		return {"ok": false, "error": "Akaun tidak dijumpai pada peranti ini. Daftar dahulu."}
	if found.get("hash", "") != _hash(str(found["username"]), password):
		return {"ok": false, "error": "Kata laluan tidak betul."}
	return {"ok": true, "error": "", "username": found["username"], "role": found.get("role", "student"),
		"avatar": found.get("avatar", "pelajar_1"), "email": found.get("email", "")}


func reset_password(email: String) -> String:
	if not is_online():
		return "Mod luar talian: kata laluan tidak boleh ditetapkan semula. Daftar akaun baharu atau main sebagai tetamu."
	# the e-mail link comes back to this page (Supabase: Auth > URL
	# Configuration must allow it), where _read_recovery_link picks it up
	var r := await _request("/auth/v1/recover?redirect_to=" + _site().uri_encode(), HTTPClient.METHOD_POST, {"email": email})
	if r["ok"]:
		return "Pautan tetapan semula telah dihantar ke e-mel anda. Semak juga folder Spam."
	return _err_text(r, "Tidak dapat menghantar e-mel.")


## where the game is served (the reset e-mail links back here)
func _site() -> String:
	if OS.has_feature("web"):
		return str(JavaScriptBridge.eval("location.origin + location.pathname"))
	return "https://explostory.com/"


## The Panel for teachers, parents and the admin (panel/), next to the game.
func panel_url() -> String:
	return _site().get_base_dir() + "/panel/"


## The reset link opens the page as ...#access_token=...&type=recovery (or
## #error=... when it has expired). Read it once and clear it from the
## address bar, so a reload does not ask again.
func _read_recovery_link() -> Dictionary:
	if not OS.has_feature("web"):
		return {}
	var h := str(JavaScriptBridge.eval("location.hash"))
	if not (h.contains("type=recovery") or h.contains("error")):
		return {}
	JavaScriptBridge.eval("history.replaceState(null, '', location.pathname + location.search)")
	var p := {}
	for part in h.trim_prefix("#").split("&"):
		var kv := part.split("=", true, 1)
		if kv.size() == 2:
			p[kv[0]] = kv[1].uri_decode()
	if str(p.get("type", "")) == "recovery" and p.has("access_token"):
		return {"token": str(p["access_token"]), "email": _token_email(str(p["access_token"]))}
	return {"error": "Pautan tetapan semula sudah tamat atau tidak sah. Minta pautan baharu."}


## the e-mail inside a Supabase access token (a JWT), to fill in the login
func _token_email(jwt: String) -> String:
	var parts := jwt.split(".")
	if parts.size() < 2:
		return ""
	var b := parts[1].replace("-", "+").replace("_", "/")
	while b.length() % 4 != 0:
		b += "="
	var d = JSON.parse_string(Marshalls.base64_to_raw(b).get_string_from_utf8())
	return str(d.get("email", "")) if d is Dictionary else ""


## the new password, with the token from the reset link. "" when it worked.
func set_new_password(token: String, password: String) -> String:
	var h := PackedStringArray(["Content-Type: application/json", "apikey: " + anon_key, "Authorization: Bearer " + token])
	var http := HTTPRequest.new()
	http.timeout = 15.0
	http.accept_gzip = false
	add_child(http)
	if http.request(url + "/auth/v1/user", h, HTTPClient.METHOD_PUT, JSON.stringify({"password": password})) != OK:
		http.queue_free()
		return "Tiada sambungan internet. Cuba lagi."
	var res: Array = await http.request_completed
	http.queue_free()
	var code: int = res[1]
	if res[0] == HTTPRequest.RESULT_SUCCESS and code >= 200 and code < 300:
		recovery = {}
		return ""
	var text := (res[3] as PackedByteArray).get_string_from_utf8()
	var r := {"code": code, "data": JSON.parse_string(text) if text != "" else null}
	if code == 401 or code == 403:
		return "Pautan tetapan semula sudah tamat. Minta pautan baharu."
	return _err_text(r, "Tidak dapat menukar kata laluan.")


## Log keluar. The last progress goes up first, then the session is ended on
## the server too, so the old token cannot sign in again. The session file is
## written empty rather than deleted: a browser keeps a deleted file until
## the next write, and "TERUSKAN SEBAGAI ..." came back after a reload.
func sign_out() -> void:
	_push_timer.stop()
	if _push_pending and is_online() and is_signed_in():
		await _do_push()
	_push_timer.stop()
	_push_pending = false
	_session_epoch += 1  # a refresh still on its way must not sign back in
	var token := access_token
	access_token = ""
	refresh_token = ""
	user_id = ""
	_refresh_timer.stop()
	Game.write_json_user(SESSION, {})
	if is_online() and token != "":
		_end_remote_session(token)


func _end_remote_session(token: String) -> void:
	var http := HTTPRequest.new()
	http.timeout = 10.0
	add_child(http)
	http.request_completed.connect(func(_a, _b, _c, _d): http.queue_free())
	var h := PackedStringArray(["Content-Type: application/json", "apikey: " + anon_key, "Authorization: Bearer " + token])
	if http.request(url + "/auth/v1/logout?scope=local", h, HTTPClient.METHOD_POST, "{}") != OK:
		http.queue_free()


## a session from sign-in or refresh: the player's details and cloud save
func _signed_in(d: Dictionary) -> Dictionary:
	_take_session(d)
	var user: Dictionary = d.get("user", {})
	var email := str(user.get("email", ""))
	var meta: Dictionary = user.get("user_metadata", {})
	var result := {"ok": true, "error": "", "email": email,
		"username": str(meta.get("username", email.get_slice("@", 0))),
		"role": str(meta.get("role", "student")), "avatar": str(meta.get("avatar", "pelajar_1"))}
	var cloud = await pull_progress()
	if cloud is Dictionary and not cloud.is_empty():
		result["cloud_save"] = cloud
	return result


## signed in on this device before: carry on without typing the password.
## {} when there is no remembered session or it has expired.
func restore_session() -> Dictionary:
	if not has_saved_session():
		return {}
	var s = Game.load_json_user(SESSION)
	var epoch := _session_epoch
	var r := await _request("/auth/v1/token?grant_type=refresh_token", HTTPClient.METHOD_POST, {"refresh_token": s["refresh_token"]})
	if epoch != _session_epoch:
		return {"ok": false, "error": "Sesi tamat. Sila log masuk semula."}
	if not r["ok"] or not (r["data"] is Dictionary):
		if int(r.get("code", 0)) != 0:  # rejected (not just offline): forget it
			sign_out()
		return {"ok": false, "error": _err_text(r, "Sesi tamat. Sila log masuk semula.")}
	return await _signed_in(r["data"])


func has_saved_session() -> bool:
	if not is_online() or not FileAccess.file_exists(SESSION):
		return false
	var s = Game.load_json_user(SESSION)
	return s is Dictionary and str(s.get("refresh_token", "")) != ""


## the e-mail of the account kept on this device ("" if not known)
func saved_session_email() -> String:
	if not FileAccess.file_exists(SESSION):
		return ""
	var s = Game.load_json_user(SESSION)
	return str(s.get("email", "")) if s is Dictionary and str(s.get("refresh_token", "")) != "" else ""


func _take_session(d: Dictionary) -> void:
	access_token = str(d.get("access_token", ""))
	refresh_token = str(d.get("refresh_token", refresh_token))
	user_id = str(d.get("user", {}).get("id", user_id))
	if refresh_token != "":
		var email := str(d.get("user", {}).get("email", ""))
		if email == "":
			email = saved_session_email()
		Game.write_json_user(SESSION, {"refresh_token": refresh_token, "email": email})
	# access tokens last about an hour: renew a little before that
	var life := float(d.get("expires_in", 3600))
	_refresh_timer.start(maxf(60.0, life - 120.0))


func _refresh() -> bool:
	if refresh_token == "":
		return false
	var epoch := _session_epoch
	var r := await _send("/auth/v1/token?grant_type=refresh_token", HTTPClient.METHOD_POST, {"refresh_token": refresh_token}, false, PackedStringArray())
	if epoch != _session_epoch:
		return false  # signed out meanwhile
	if r["ok"] and r["data"] is Dictionary:
		_take_session(r["data"])
		return true
	_refresh_timer.start(RETRY * 3)  # offline for now: try again later
	return false


func _local_accounts() -> Dictionary:
	var a = Game.load_json_user(LOCAL_ACCOUNTS)
	return a if a is Dictionary else {}


func _hash(username: String, password: String) -> String:
	return ("explostory:" + username.to_lower() + ":" + password).sha256_text()


# ------------------------------------------------------------------ progress sync (FR-PROG-04)
func push_progress(_save: Dictionary) -> void:
	if not (is_online() and is_signed_in()):
		return
	_push_pending = true
	if _push_timer.is_stopped():
		_push_timer.start()


func _do_push() -> void:
	if not _push_pending:
		return
	_push_pending = false
	var s: Dictionary = Game.save
	var r := await _request("/rest/v1/player_progress", HTTPClient.METHOD_POST, {
		"user_id": user_id,
		"current_level": int(s.get("level", 1)),
		"total_coins": int(s.get("coins", 0)),
		"total_exp": int(s.get("exp", 0)),
		"save_data": s,
	}, true, PackedStringArray(["Prefer: resolution=merge-duplicates,return=minimal"]))
	synced = r["ok"]
	if not synced:  # no internet: the save is safe on the device, try again soon
		_push_pending = true
		if int(r.get("code", 0)) == 401:
			await _refresh()
		_push_timer.start(RETRY)
		return
	var rows: Array = []
	for z in s.get("zones", {}).keys():
		var st: Dictionary = s["zones"][z]
		if int(st.get("total", 0)) > 0:
			rows.append({"user_id": user_id, "topic_id": "t4_b%s_%s" % [str(z).get_slice("_", 0), z],
				"correct_answers": int(st.get("first_try", 0)), "incorrect_answers": int(st.get("retries", 0)),
				"mastery_percentage": Game.mastery_percent(z)})
	if rows.size() > 0:
		await _request("/rest/v1/syllabus_mastery?on_conflict=user_id,topic_id", HTTPClient.METHOD_POST, rows, true,
			PackedStringArray(["Prefer: resolution=merge-duplicates,return=minimal"]))
	await push_stats()


func pull_progress() -> Variant:
	if not (is_online() and is_signed_in()):
		return null
	var r := await _request("/rest/v1/player_progress?select=save_data&user_id=eq." + user_id, HTTPClient.METHOD_GET, null, true)
	if r["ok"] and r["data"] is Array and r["data"].size() > 0:
		return r["data"][0].get("save_data", null)
	return null


## Anonymous hint usage for teacher analytics (no user id stored).
func log_hint(puzzle_id: String, tier: int) -> void:
	if not is_online():
		return
	_request("/rest/v1/hint_usage", HTTPClient.METHOD_POST, {"puzzle_id": puzzle_id, "tier": tier}, false,
		PackedStringArray(["Prefer: return=minimal"]))


## Anonymous star rating (kotak bintang). Kept on this device first and sent
## when online; anything not sent yet goes out the next time the game starts.
func send_rating(stars: int, comment: String, context: String) -> void:
	var row := {
		"stars": clampi(stars, 1, 5),
		"comment": comment.left(300),
		"context": context,
		"level": int(Game.save.get("level", 1)),
		"bab": (Game.save.get("chapters_done", []) as Array).size(),
		"lang": str(Game.settings.get("lang", "ms")),
		"device": "touch" if Game.controls_on_screen() else "desktop",
	}
	var pending := _pending_ratings()
	pending.append(row)
	Game.write_json_user(RATINGS_PENDING, pending)
	await flush_ratings()


func _pending_ratings() -> Array:
	var p = Game.load_json_user(RATINGS_PENDING)
	return p if p is Array else []


func flush_ratings() -> void:
	if not is_online():
		return
	var sent := _pending_ratings()
	if sent.is_empty():
		return
	var r := await _request("/rest/v1/game_ratings", HTTPClient.METHOD_POST, sent, false,
		PackedStringArray(["Prefer: return=minimal"]))
	if r["ok"]:  # keep only what was added while this was on its way
		Game.write_json_user(RATINGS_PENDING, _pending_ratings().slice(sent.size()))


# ------------------------------------------------------------------ Bilik Pertarungan
## Friends and battle rooms (supabase/multiplayer.sql). All need a signed-in
## online account; offline the game offers the bot battle instead.
## NOTE: not tested against a live Supabase project yet.

func can_play_online() -> bool:
	return is_online() and is_signed_in()


## Calls a Postgres function. {"ok", "code", "data"}
func db_call(fn: String, args: Dictionary = {}) -> Dictionary:
	if not can_play_online():
		return {"ok": false, "code": 0, "data": null}
	return await _request("/rest/v1/rpc/" + fn, HTTPClient.METHOD_POST, args, true)


## Kempen Syiling (supabase/patch_kempen.sql): what this account already
## claimed on the server (another device counts too). [] when offline.
func kempen_status() -> Array:
	var r := await db_call("kempen_status")
	if r["ok"] and r["data"] is Dictionary:
		var c = r["data"].get("claimed", [])
		return c if c is Array else []
	return []


## 'ok', 'already', 'ended', 'unverified', 'short', 'signin' or 'error'
func kempen_claim(kind: String, stars: int = 0, comment: String = "") -> String:
	var args := {"p_kind": kind}
	if kind == "feedback":
		args["p_stars"] = stars
		args["p_comment"] = comment
	var r := await db_call("kempen_claim", args)
	return str(r["data"]) if r["ok"] and r["data"] is String else "error"


## The server's Player ID replaces the local one so friends can find you.
func sync_player_code() -> void:
	var r := await db_call("ensure_player_code")
	if r["ok"] and r["data"] is String and str(r["data"]) != "":
		Game.save["player_id"] = str(r["data"])
		Game.persist()


func add_friend(code: String) -> String:
	var r := await db_call("add_friend", {"p_code": code.strip_edges().to_upper()})
	return str(r["data"]) if r["ok"] else "error"


func my_friends() -> Array:
	var r := await db_call("my_friends")
	return r["data"] if r["ok"] and r["data"] is Array else []


func _me_args() -> Dictionary:
	var p: Dictionary = Game.save["profile"]
	return {"p_name": str(p.get("display_name", p["username"])), "p_avatar": str(p.get("avatar", "pelajar_1")), "p_skin": Game.battle_look()}


func create_room() -> String:
	var r := await db_call("create_room", _me_args())
	return str(r["data"]) if r["ok"] else ""


func join_room(code: String) -> String:
	var args := _me_args()
	args["p_code"] = code.strip_edges().to_upper()
	var r := await db_call("join_room", args)
	return str(r["data"]) if r["ok"] else "error"


## the host of a finished Kuiz room plays it again with the same players
## (supabase/patch_bilik_nombor.sql); "ok" or why not
func restart_battle(code: String) -> String:
	var r := await db_call("restart_battle", {"p_code": code})
	return str(r["data"]) if r["ok"] else "error"


func room_state(code: String) -> Dictionary:
	var r := await db_call("battle_state", {"p_code": code})
	return r["data"] if r["ok"] and r["data"] is Dictionary else {}


# ------------------------------------------------------------------ Papan Markah
## supabase/leaderboard.sql. NOTE: not tested against a live project yet.

## Sends name, outfit, negeri, total EXP and wins (rides on the debounced
## progress push, so at most every few seconds).
func push_stats() -> void:
	var p: Dictionary = Game.save["profile"]
	await db_call("update_my_stats", {"p_name": str(p.get("display_name", p["username"])), "p_skin": Game.skin_folder(),
		"p_negeri": str(p.get("negeri", "")), "p_exp": int(Game.save.get("exp", 0)),
		"p_wins": int(Game.save.get("battle", {}).get("wins", 0))})


## scope: "all" | "negeri" | "friends". {} when offline or on error, else
## {rows: [{rank, name, skin, negeri, exp, wins, me}], me: {...}}
func leaderboard(scope: String) -> Dictionary:
	var r := await db_call("leaderboard", {"p_scope": scope})
	return r["data"] if r["ok"] and r["data"] is Dictionary else {}


## host only, in the lobby: chapter, "pvp" | "coop", bot level (supabase/patch_tetapan_bilik.sql)
func set_room_config(code: String, chapter: int, team: String, level: String) -> String:
	var r := await db_call("set_room_config", {"p_code": code, "p_chapter": chapter, "p_team": team, "p_level": level})
	return str(r["data"]) if r["ok"] else "error"


## the room's mode ("kuiz" | "gelanggang") and Gelanggang stage too
## (supabase/patch_gelanggang_dalam_talian.sql)
func set_room_options(code: String, chapter: int, team: String, level: String, mode: String, stage: String) -> String:
	var r := await db_call("set_room_options", {"p_code": code, "p_chapter": chapter, "p_team": team, "p_level": level,
		"p_mode": mode, "p_stage": stage})
	return str(r["data"]) if r["ok"] else "error"


func start_battle(code: String) -> String:
	var r := await db_call("start_battle", {"p_code": code})
	return str(r["data"]) if r["ok"] else "error"
