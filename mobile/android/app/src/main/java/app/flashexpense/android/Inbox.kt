package app.flashexpense.android

import android.content.Context
import android.provider.Telephony

/**
 * The SMS inbox (Telephony provider), bank senders only. Each row is parsed on-device inside
 * Sync.scan() immediately after reading; raw SMS text is never persisted or transmitted.
 */
class Inbox(private val context: Context, private val senders: BankSenders) {
    private val likeClause = senders.cores.joinToString(" OR ", "(", ")") { "${Telephony.Sms.ADDRESS} LIKE ?" }
    private val likeArgs = senders.cores.map { "%$it%" }

    fun page(afterMs: Long, afterId: Long?): Pair<List<InboxRow>, Long?> {
        val projection = arrayOf(Telephony.Sms._ID, Telephony.Sms.ADDRESS, Telephony.Sms.BODY, Telephony.Sms.DATE)
        val (where, args) = if (afterId == null) {
            "${Telephony.Sms.DATE} > ? AND $likeClause" to arrayOf(afterMs.toString(), *likeArgs.toTypedArray())
        } else {
            "(${Telephony.Sms.DATE} > ? OR ${Telephony.Sms._ID} > ?) AND $likeClause" to
                arrayOf(afterMs.toString(), afterId.toString(), *likeArgs.toTypedArray())
        }
        val cursor = context.contentResolver.query(
            Telephony.Sms.Inbox.CONTENT_URI,
            projection,
            where,
            args,
            "${Telephony.Sms.DATE} ASC, ${Telephony.Sms._ID} ASC",
        ) ?: return emptyList<InboxRow>() to null
        var maxId: Long? = null
        val rows = cursor.use { c ->
            val all = generateSequence {
                if (c.moveToNext()) {
                    val id = c.getLong(0)
                    maxId = maxOf(maxId ?: id, id)
                    InboxRow(id.toString(), c.getString(1) ?: "", c.getString(2) ?: "", c.getLong(3))
                } else {
                    null
                }
            }.filter { senders.accepts(it.sender, it.body) && Wire.sendable(it.sender, it.body) }
            Wire.page(all)
        }
        return rows to maxId
    }
}
