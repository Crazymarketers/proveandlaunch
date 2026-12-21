// The database side of test texts to our own handsets (migration 0119; partners/Prober.kt).
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.partners.DueProbe
import com.proveandlaunch.smsgateway.partners.ProbeStore

/**
 * Calls messaging.gw_probes_due, gw_probe_sent and gw_probe_report, the only probe functions the gateway role may run.
 * The database decides what is due (switched on, handsets, routes, window, daily cap) and records each test text as
 * taken before returning it. On its own connection, so it never waits behind the accept path (finding S-041).
 */
class PgProbes(private val db: Db) : ProbeStore {
    override fun due(limit: Int): List<DueProbe> = db.use { c ->
        c.prepareStatement("select probe_id, partner_id::text, msisdn, country, sender, token from messaging.gw_probes_due(?)").use { ps ->
            ps.queryTimeout = 10
            ps.setInt(1, limit)
            ps.executeQuery().use { rs ->
                buildList { while (rs.next()) add(DueProbe(rs.getLong(1), rs.getString(2), rs.getString(3).toLong(), rs.getString(4), rs.getString(5), rs.getString(6))) }
            }
        }
    }

    override fun sent(probeId: Long, partnerRef: String?) = db.use { c ->
        c.prepareStatement("select messaging.gw_probe_sent(?, ?)").use { ps ->
            ps.queryTimeout = 5
            ps.setLong(1, probeId); ps.setString(2, partnerRef ?: "")
            ps.executeQuery().close()
        }
    }

    override fun report(partnerId: String, partnerRef: String, state: String) = db.use { c ->
        c.prepareStatement("select messaging.gw_probe_report(?::uuid, ?, ?)").use { ps ->
            ps.queryTimeout = 5
            ps.setString(1, partnerId); ps.setString(2, partnerRef); ps.setString(3, state)
            ps.executeQuery().close()
        }
    }
}
