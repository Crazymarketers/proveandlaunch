// The campaign feeder's database side: messaging.gw_campaigns_due, gw_campaign_take and gw_campaign_mark (migration
// 0083). The gateway role can only call these functions, never read the campaign tables.
package com.proveandlaunch.smsgateway.db

import com.proveandlaunch.smsgateway.MessageClass
import com.proveandlaunch.smsgateway.campaign.Campaign
import com.proveandlaunch.smsgateway.campaign.CampaignStore
import com.proveandlaunch.smsgateway.campaign.Recipient

class PgCampaignStore(private val db: Db) : CampaignStore {
    override fun due(): List<Campaign> = db.use { c ->
        c.prepareStatement("select id::text, tenant_id::text, sender, class, text_enc, per_minute, can_text, senders, reviewed from messaging.gw_campaigns_due()").use { ps ->
            ps.executeQuery().use { rs ->
                buildList {
                    while (rs.next()) {
                        val cls = MessageClass.entries.firstOrNull { classKey(it) == rs.getString(4) } ?: continue
                        @Suppress("UNCHECKED_CAST")
                        val senders = (rs.getArray(8).array as Array<String>).toSet()
                        add(Campaign(rs.getString(1), rs.getString(2), rs.getString(3), cls, rs.getString(5), rs.getInt(6), rs.getBoolean(7), senders, rs.getBoolean(9)))
                    }
                }
            }
        }
    }

    override fun take(campaignId: String, limit: Int): List<Recipient> = db.use { c ->
        c.prepareStatement("select seq, msisdn, ref, accepted from messaging.gw_campaign_take(?::uuid, ?)").use { ps ->
            ps.setString(1, campaignId); ps.setInt(2, limit)
            ps.executeQuery().use { rs -> buildList { while (rs.next()) add(Recipient(rs.getInt(1), rs.getLong(2), rs.getString(3), rs.getBoolean(4))) } }
        }
    }

    override fun mark(campaignId: String, results: List<Pair<Int, Boolean>>, pause: String?): String = db.use { c ->
        val json = results.joinToString(",", "[", "]") { (seq, ok) -> """{"seq":$seq,"ok":$ok}""" }
        c.prepareStatement("select messaging.gw_campaign_mark(?::uuid, ?::jsonb, ?)").use { ps ->
            ps.setString(1, campaignId); ps.setString(2, json); ps.setString(3, pause)
            ps.executeQuery().use { rs -> rs.next(); rs.getString(1) ?: "" }
        }
    }
}
