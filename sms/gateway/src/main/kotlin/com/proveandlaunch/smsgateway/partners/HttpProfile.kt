// How to talk to one HTTP-only partner: where to post, how to sign in, which field holds what, where its message id
// comes back, and how to read its delivery reports. Every HTTP SMS API names these differently, so the super admin
// describes the partner once (partners.http_profile, migration 0107) instead of us writing code per partner. The
// app checks the same rules when the profile is saved (modules/messaging/http-partners.ts).
package com.proveandlaunch.smsgateway.partners

import com.proveandlaunch.smsgateway.ReportState
import com.proveandlaunch.smsgateway.http.JsonReader

/**
 * One partner's HTTP API. Field names are plain names or dotted paths ("messages.0.id"); `{system_id}` in [path] is the
 * partner login. [auth] is how the secret goes: "bearer" (Authorization: Bearer), "basic" (system_id and secret),
 * "header" (the header named [authName]) or "body" (the field named [authName]). Never in the web address.
 */
data class HttpProfile(
    val path: String,
    val body: String,
    val auth: String,
    val authName: String?,
    val to: String,
    val from: String,
    val text: String,
    /** "digits" (2348031234567) or "plus" (+2348031234567). */
    val number: String,
    /** Field for our report address, when the partner takes one per message (else it is set once at the partner). */
    val reportUrl: String?,
    /** Field for our message id, which some partners echo in reports. */
    val ref: String?,
    /** Fixed fields every request carries (route, type), strings only. */
    val extra: Map<String, String>,
    /** Where the partner's message id is in its answer. */
    val id: String,
    /** Delivery reports: where the list is (null: the body is one report or a list), and the id, status and error fields. */
    val reportList: String?,
    val reportId: String,
    val reportStatus: String,
    val reportError: String?,
    /** The partner's status words, upper case, to our final states. Words not listed are "on the way" and skipped. */
    val states: Map<String, ReportState>,
) {
    companion object {
        private val NAME = Regex("^[A-Za-z0-9_.-]{1,64}$")
        private val HEADER = Regex("^[A-Za-z0-9-]{1,64}$")
        private val PATH = Regex("^/[A-Za-z0-9/_.~%{}-]{0,200}$")
        // Headers we set ourselves, or that would change how the request is read: never a partner's auth header.
        private val RESERVED = setOf("host", "content-length", "content-type", "transfer-encoding", "connection", "user-agent")

        /**
         * Reads and checks a profile (JSON from gw_config). Throws IllegalArgumentException with a short reason, so a
         * bad profile leaves that one partner unloaded and audited instead of failing the reload.
         */
        @Suppress("UNCHECKED_CAST")
        fun parse(json: String): HttpProfile {
            val m = JsonReader(json, maxDepth = 3, maxString = 300, maxItems = 40).read() as? Map<String, Any?> ?: throw IllegalArgumentException("not an object")
            fun s(k: String) = (m[k] as? String)?.takeIf { it.isNotEmpty() }
            fun name(k: String) = s(k)?.also { require(NAME.matches(it)) { "bad field name $k" } }
            val path = s("path") ?: "/"
            require(PATH.matches(path) && ".." !in path) { "bad path" }
            val body = s("body") ?: "json"
            require(body in setOf("json", "form")) { "bad body" }
            val auth = s("auth") ?: "bearer"
            require(auth in setOf("bearer", "basic", "header", "body")) { "bad auth" }
            val authName = s("auth_name")
            if (auth == "header") require(authName != null && HEADER.matches(authName) && authName.lowercase() !in RESERVED) { "bad auth header" }
            if (auth == "body") require(authName != null && NAME.matches(authName)) { "bad auth field" }
            val number = s("number") ?: "digits"
            require(number in setOf("digits", "plus")) { "bad number" }
            val extra = (m["extra"] as? Map<String, Any?> ?: emptyMap()).mapValues { (k, v) ->
                require(NAME.matches(k) && v is String && v.length <= 100) { "bad extra field" }; v as String
            }
            val report = m["report"] as? Map<String, Any?> ?: emptyMap()
            fun r(k: String) = (report[k] as? String)?.takeIf { it.isNotEmpty() }?.also { require(NAME.matches(it)) { "bad report field $k" } }
            val states = (report["states"] as? Map<String, Any?> ?: emptyMap()).entries.associate { (k, v) ->
                require(k.length in 1..40) { "bad status word" }
                k.uppercase() to (runCatching { ReportState.valueOf(v as String) }.getOrNull() ?: throw IllegalArgumentException("bad state for $k"))
            }
            return HttpProfile(path, body, auth, authName, name("to") ?: "to", name("from") ?: "from", name("text") ?: "text", number,
                name("report_url"), name("ref"), extra, name("id") ?: "id",
                r("list"), r("id") ?: "id", r("status") ?: "status", r("error"), states)
        }

        /** The value at a dotted path ("messages.0.id") in parsed JSON, or null. */
        fun at(root: Any?, path: String): Any? = path.split('.').fold(root) { node, step ->
            when (node) {
                is Map<*, *> -> node[step]
                is List<*> -> step.toIntOrNull()?.let { node.getOrNull(it) }
                else -> null
            }
        }
    }
}
