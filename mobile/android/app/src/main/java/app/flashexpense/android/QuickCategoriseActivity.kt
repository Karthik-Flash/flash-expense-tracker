package app.flashexpense.android

import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.CheckBox
import android.widget.FrameLayout
import android.widget.GridLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationManagerCompat

/**
 * Lightweight, non-exported translucent native modal sheet launched from a debit notification's
 * "Categorise" button (UpgradePhase 2).
 *
 * Opens in <50 ms right over the current app without launching MainActivity or booting WebView.
 * Reads cached categories from local SQLite, lets the user tap a category (with an "Always for
 * [Payee]" toggle) or Ignore, cancels the notification, updates local merchant_cache when Always
 * is checked, queues/attaches the quick_action offline-safely, and finishes immediately.
 */
class QuickCategoriseActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val eventHash = intent.getStringExtra(EXTRA_EVENT_HASH)?.takeIf { it.isNotBlank() }
        if (eventHash == null) {
            finish()
            return
        }
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        val amountPaise = intent.getLongExtra(EXTRA_AMOUNT_PAISE, 0L)
        val payeeName = intent.getStringExtra(EXTRA_PAYEE_NAME)?.takeIf { it.isNotBlank() }
        val counterpartyRaw = intent.getStringExtra(EXTRA_COUNTERPARTY_RAW)?.takeIf { it.isNotBlank() }
        val currentSlug = intent.getStringExtra(EXTRA_CURRENT_CATEGORY)?.takeIf { it.isNotBlank() }
        val isSuggested = intent.getBooleanExtra(EXTRA_IS_SUGGESTED, false)

        window?.apply {
            setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT)
            setGravity(Gravity.BOTTOM)
        }

        val dark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
        val surfaceBg = if (dark) Color.parseColor("#18191D") else Color.parseColor("#FFFFFF")
        val textPrimary = if (dark) Color.parseColor("#F4F4F6") else Color.parseColor("#111318")
        val textMuted = if (dark) Color.parseColor("#A1A6B3") else Color.parseColor("#5C6370")
        val chipBg = if (dark) Color.parseColor("#25272E") else Color.parseColor("#F3F4F6")
        val chipStroke = if (dark) Color.parseColor("#353842") else Color.parseColor("#E2E5EC")
        val accentBg = if (dark) Color.parseColor("#1B3A2D") else Color.parseColor("#E6F4EC")
        val accentText = if (dark) Color.parseColor("#6EE7B7") else Color.parseColor("#0F6A44")
        val accentStroke = if (dark) Color.parseColor("#2F6E52") else Color.parseColor("#1A8A59")

        val queue = SmsQueue(this)
        val categories = queue.categories().filter { it.slug != "uncategorised" }

        // Fullscreen translucent backdrop; tap outside dismisses cleanly.
        val backdrop = FrameLayout(this).apply {
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            )
            setOnClickListener { finish() }
        }

        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = dp(20)
            setPadding(pad, dp(16), pad, dp(22))
            background = GradientDrawable().apply {
                setColor(surfaceBg)
                cornerRadii = floatArrayOf(
                    dp(20).toFloat(), dp(20).toFloat(),
                    dp(20).toFloat(), dp(20).toFloat(),
                    0f, 0f, 0f, 0f,
                )
            }
            isClickable = true // prevent clicks on sheet from hitting backdrop
        }

        // Top drag pill
        val pill = View(this).apply {
            background = GradientDrawable().apply {
                setColor(chipStroke)
                cornerRadius = dp(3).toFloat()
            }
        }
        card.addView(
            pill,
            LinearLayout.LayoutParams(dp(36), dp(4)).apply {
                gravity = Gravity.CENTER_HORIZONTAL
                bottomMargin = dp(14)
            },
        )

        // Header row: "Paid ₹120 to Test Cafe" + close button
        val header = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
        }
        val titleText = buildString {
            append("Paid ")
            append(if (amountPaise > 0L) Wire.rupees(amountPaise) else "")
            if (payeeName != null) append(" to $payeeName")
        }.trim().ifEmpty { "Categorise payment" }

        val titleView = TextView(this).apply {
            text = titleText
            setTextColor(textPrimary)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
            typeface = Typeface.DEFAULT_BOLD
            maxLines = 2
        }
        header.addView(titleView, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f))

        val closeBtn = TextView(this).apply {
            text = "✕"
            setTextColor(textMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
            setPadding(dp(10), dp(4), dp(4), dp(4))
            setOnClickListener { finish() }
        }
        header.addView(closeBtn)
        card.addView(header, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))

        // "Always for [Payee]" toggle (default ON when we have counterparty metadata)
        val alwaysCheck: CheckBox? = if (payeeName != null && counterpartyRaw != null) {
            CheckBox(this).apply {
                text = "Always for $payeeName"
                isChecked = true
                setTextColor(textMuted)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            }.also { cb ->
                card.addView(
                    cb,
                    LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                        topMargin = dp(8)
                    },
                )
            }
        } else {
            null
        }

        // Scrollable 2-column grid of category chips
        val grid = GridLayout(this).apply {
            columnCount = 2
            useDefaultMargins = false
        }
        for (cat in categories) {
            val selected = cat.slug == currentSlug
            val chip = TextView(this).apply {
                text = if (selected && isSuggested) "${cat.name} ★" else cat.name
                setTextColor(if (selected) accentText else textPrimary)
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
                typeface = if (selected) Typeface.DEFAULT_BOLD else Typeface.DEFAULT
                gravity = Gravity.CENTER_VERTICAL
                maxLines = 1
                setPadding(dp(12), dp(11), dp(12), dp(11))
                background = GradientDrawable().apply {
                    setColor(if (selected) accentBg else chipBg)
                    setStroke(dp(1), if (selected) accentStroke else chipStroke)
                    cornerRadius = dp(12).toFloat()
                }
                setOnClickListener {
                    val scope = if (alwaysCheck?.isChecked == true) "merchant" else "txn"
                    if (notifId > 0) NotificationManagerCompat.from(this@QuickCategoriseActivity).cancel(notifId)
                    if (scope == "merchant") {
                        queue.upsertMerchantCategory(counterpartyRaw, payeeName, cat.slug, cat.name)
                    }
                    val attached = queue.recordQuickAction(
                        clientEventHash = eventHash,
                        action = ACTION_SET_CATEGORY,
                        category = cat.slug,
                        scope = scope,
                    )
                    queue.log("quick_action", "cat:${cat.slug}/$scope (${if (attached) "attached" else "queued"})")
                    Work.upload(this@QuickCategoriseActivity, "quick_action")
                    Toast.makeText(this@QuickCategoriseActivity, "Categorised as ${cat.name}", Toast.LENGTH_SHORT).show()
                    finish()
                }
            }
            val params = GridLayout.LayoutParams().apply {
                width = 0
                height = ViewGroup.LayoutParams.WRAP_CONTENT
                columnSpec = GridLayout.spec(GridLayout.UNDEFINED, 1f)
                setMargins(dp(4), dp(4), dp(4), dp(4))
            }
            grid.addView(chip, params)
        }

        val scroll = ScrollView(this).apply {
            addView(grid, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        }
        val maxScrollHeight = (resources.displayMetrics.heightPixels * 0.48f).toInt()
        card.addView(
            scroll,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(12)
                height = minOf(maxScrollHeight, dp(320))
            },
        )

        // Subtle bottom "Ignore this payment" button
        val ignoreBtn = TextView(this).apply {
            text = "Ignore this payment"
            setTextColor(textMuted)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13.5f)
            gravity = Gravity.CENTER
            setPadding(dp(12), dp(12), dp(12), dp(6))
            setOnClickListener {
                if (notifId > 0) NotificationManagerCompat.from(this@QuickCategoriseActivity).cancel(notifId)
                val attached = queue.recordQuickAction(eventHash, NotificationActionReceiver.IGNORE)
                queue.log("quick_action", "ignore (${if (attached) "attached" else "queued"})")
                Work.upload(this@QuickCategoriseActivity, "quick_action")
                Toast.makeText(this@QuickCategoriseActivity, "Payment ignored", Toast.LENGTH_SHORT).show()
                finish()
            }
        }
        card.addView(
            ignoreBtn,
            LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply {
                topMargin = dp(8)
            },
        )

        backdrop.addView(
            card,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM),
        )
        setContentView(backdrop)
    }

    private fun dp(value: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value.toFloat(), resources.displayMetrics).toInt()

    companion object {
        const val ACTION_SET_CATEGORY = "set_category"
        const val EXTRA_EVENT_HASH = "flash_cat_event_hash"
        const val EXTRA_NOTIF_ID = "flash_cat_notif_id"
        const val EXTRA_AMOUNT_PAISE = "flash_cat_amount_paise"
        const val EXTRA_PAYEE_NAME = "flash_cat_payee_name"
        const val EXTRA_COUNTERPARTY_RAW = "flash_cat_counterparty_raw"
        const val EXTRA_CURRENT_CATEGORY = "flash_cat_current_category"
        const val EXTRA_IS_SUGGESTED = "flash_cat_is_suggested"
    }
}
