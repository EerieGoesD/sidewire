package com.eeriegoesd.sidewire.amazon

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.amazon.device.iap.PurchasingListener
import com.amazon.device.iap.PurchasingService
import com.amazon.device.iap.model.FulfillmentResult
import com.amazon.device.iap.model.ProductDataResponse
import com.amazon.device.iap.model.PurchaseResponse
import com.amazon.device.iap.model.PurchaseUpdatesResponse
import com.amazon.device.iap.model.Receipt
import com.amazon.device.iap.model.UserDataResponse
import java.util.Date

// Amazon's in-app purchase for the Amazon Appstore build (Fire tablets): the
// one-time unlock after the 7-day trial, and the Remote subscription (monthly
// or yearly). Called from Rust (src-tauri/src/licensing.rs, mod other_store), which keeps the trial and the cache exactly
// as for Google Play. Written from Amazon's "Implement Appstore SDK IAP".
// Amazon answers every request later, through the listener; the request's id
// says which call it belongs to.
@InvokeArg
class BuyRemoteArgs {
  var productId: String = ""
}

@TauriPlugin
class AmazonIapPlugin(private val activity: Activity) : Plugin(activity), PurchasingListener {

  private val main = Handler(Looper.getMainLooper())
  // Calls waiting for Amazon's answer, by request id. Main thread only.
  private val products = HashMap<String, Asked>()
  private val reads = HashMap<String, Read>()
  // The purchase whose Amazon screen is open. One at a time.
  private var buying: Invoke? = null

  // What is being bought: the unlock or one of the two plans.
  private var item = UNLOCK_ID

  private class Asked(val done: (ProductDataResponse) -> Unit, val failed: (String) -> Unit)

  // One read of everything this Amazon account bought here. It comes in pages.
  private class Read(val done: (Read) -> Unit, val failed: (String) -> Unit) {
    var owned = false
    // The running Remote plan, and whose it is: the relay asks Amazon itself.
    var remote: Receipt? = null
    var userId = ""
    var over = false
  }

  init {
    PurchasingService.registerListener(activity.applicationContext, this)
  }

  private fun ask(ids: Set<String>, done: (ProductDataResponse) -> Unit, failed: (String) -> Unit) {
    val id = PurchasingService.getProductData(ids).toString()
    products[id] = Asked(done, failed)
    main.postDelayed({ products.remove(id)?.failed?.invoke(NO_ANSWER) }, ANSWER_MS)
  }

  // The unlock's price as Amazon formats it for this account's country, and
  // whether Amazon knows the product at all.
  @Command
  fun product(invoke: Invoke) {
    main.post {
      ask(setOf(UNLOCK_ID), { r ->
        val p = r.productData[UNLOCK_ID]
        invoke.resolve(JSObject().apply {
          put("known", p != null)
          put("price", p?.price ?: "")
        })
      }, { err -> invoke.reject(err) })
    }
  }

  // Whether this Amazon account owns the unlock. Never opens a screen.
  @Command
  fun owned(invoke: Invoke) {
    main.post {
      readBought(
        { r -> invoke.resolve(JSObject().apply { put("owned", r.owned) }) },
        { err -> invoke.reject(err) }
      )
    }
  }

  // The two Remote plans as Amazon prices them for this account's country. A
  // plan Amazon does not know is left out, never made up.
  @Command
  fun remoteProducts(invoke: Invoke) {
    main.post {
      ask(REMOTE_IDS, { r ->
        val out = JSObject()
        r.productData.forEach { (sku, p) ->
          val plan = JSObject()
          plan.put("price", p.price ?: "")
          // Amazon gives the price as text only.
          plan.put("micros", 0)
          if (sku == REMOTE_MONTHLY) out.put("monthly", plan)
          if (sku == REMOTE_YEARLY) out.put("yearly", plan)
        }
        invoke.resolve(out)
      }, { err -> invoke.reject(err) })
    }
  }

  // The running Remote subscription, with what the relay needs to ask Amazon
  // about it before it opens a Remote room.
  @Command
  fun remoteOwned(invoke: Invoke) {
    main.post {
      readBought({ r ->
        val out = JSObject()
        val receipt = r.remote
        out.put("owned", receipt != null)
        if (receipt != null) {
          out.put("receiptId", receipt.receiptId)
          out.put("userId", r.userId)
        }
        invoke.resolve(out)
      }, { err -> invoke.reject(err) })
    }
  }

  // Opens Amazon's own purchase screen for the unlock.
  @Command
  fun buy(invoke: Invoke) = startBuying(invoke, UNLOCK_ID)

  @Command
  fun buyRemote(invoke: Invoke) {
    val id = invoke.parseArgs(BuyRemoteArgs::class.java).productId
    if (id !in REMOTE_IDS) {
      invoke.reject("Unknown plan.")
      return
    }
    startBuying(invoke, id)
  }

  // Amazon's own page for this account's app subscriptions: cancel, renew.
  @Command
  fun manageRemote(invoke: Invoke) {
    try {
      activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(MANAGE_URL)))
      invoke.resolve()
    } catch (e: Exception) {
      invoke.reject(e.message ?: e.toString())
    }
  }

  private fun startBuying(invoke: Invoke, id: String) {
    main.post {
      buying?.reject(CANCELED)
      buying = invoke
      item = id
      PurchasingService.purchase(id)
    }
  }

  private fun finish(owned: Boolean?, error: String?) {
    val invoke = buying ?: return
    buying = null
    if (owned == true) invoke.resolve(JSObject().apply { put("owned", true) })
    else invoke.reject(error ?: CANCELED)
  }

  private fun readBought(done: (Read) -> Unit, failed: (String) -> Unit) {
    val read = Read(done, failed)
    // true: the whole history, not only what changed since the last look.
    reads[PurchasingService.getPurchaseUpdates(true).toString()] = read
    main.postDelayed({
      if (!read.over) {
        read.over = true
        read.failed(NO_ANSWER)
      }
    }, ANSWER_MS)
  }

  // Refunded and canceled purchases stay in the history with a cancel date.
  private fun isUnlock(r: Receipt?) = r != null && r.sku == UNLOCK_ID && !r.isCanceled

  // An ended subscription has a cancel date in the past. Amazon names the plan
  // in termSku and the subscription both plans belong to in sku.
  private fun isRemote(r: Receipt?) =
    r != null && (r.cancelDate == null || r.cancelDate.after(Date())) && (r.sku in REMOTE_IDS || r.termSku in REMOTE_IDS)

  // Tells Amazon the purchase was handed over.
  private fun fulfilled(r: Receipt) =
    PurchasingService.notifyFulfillment(r.receiptId, FulfillmentResult.FULFILLED)

  override fun onProductDataResponse(response: ProductDataResponse) {
    main.post {
      val asked = products.remove(response.requestId.toString()) ?: return@post
      if (response.requestStatus == ProductDataResponse.RequestStatus.SUCCESSFUL) asked.done(response)
      else asked.failed("iap:${response.requestStatus}")
    }
  }

  override fun onPurchaseUpdatesResponse(response: PurchaseUpdatesResponse) {
    main.post {
      val read = reads.remove(response.requestId.toString()) ?: return@post
      if (read.over) return@post
      if (response.requestStatus != PurchaseUpdatesResponse.RequestStatus.SUCCESSFUL) {
        read.over = true
        read.failed("iap:${response.requestStatus}")
        return@post
      }
      read.userId = response.userData?.userId ?: ""
      response.receipts.forEach {
        if (isUnlock(it)) read.owned = true
        else if (isRemote(it)) read.remote = it
        else return@forEach
        fulfilled(it)
      }
      if (response.hasMore()) {
        // false: the next page of the same history.
        reads[PurchasingService.getPurchaseUpdates(false).toString()] = read
      } else {
        read.over = true
        read.done(read)
      }
    }
  }

  override fun onPurchaseResponse(response: PurchaseResponse) {
    main.post {
      when (response.requestStatus) {
        PurchaseResponse.RequestStatus.SUCCESSFUL -> {
          if (if (item == UNLOCK_ID) isUnlock(response.receipt) else isRemote(response.receipt)) {
            fulfilled(response.receipt)
            finish(true, null)
          } else {
            finish(null, "iap:receipt")
          }
        }
        // Bought before on this Amazon account: read it back.
        PurchaseResponse.RequestStatus.ALREADY_PURCHASED ->
          readBought({ r -> finish(if (item == UNLOCK_ID) r.owned else r.remote != null, "iap:ALREADY_PURCHASED") }, { err -> finish(null, err) })
        // Amazon answers FAILED when the person closes its screen, and shows
        // its own message for anything else.
        PurchaseResponse.RequestStatus.FAILED -> finish(null, CANCELED)
        else -> finish(null, "iap:${response.requestStatus}")
      }
    }
  }

  override fun onUserDataResponse(response: UserDataResponse) {}

  companion object {
    // Must match the SKU created in Amazon's console exactly, and UNLOCK_ID in
    // licensing.rs.
    private const val UNLOCK_ID = "com.eeriegoesd.sidewire.unlock"
    // The two plans of one subscription. The same two IDs are in App.tsx and
    // in relay-worker/src/store-proof.js.
    private const val REMOTE_MONTHLY = "com.eeriegoesd.sidewire.remote.monthly"
    private const val REMOTE_YEARLY = "com.eeriegoesd.sidewire.remote.yearly"
    private val REMOTE_IDS = setOf(REMOTE_MONTHLY, REMOTE_YEARLY)
    private const val MANAGE_URL = "amzn://apps/library/subscriptions"
    // The page treats any error with "cancel" in it as the user backing out.
    private const val CANCELED = "Purchase canceled."
    private const val NO_ANSWER = "The Amazon Appstore did not answer."
    private const val ANSWER_MS = 15_000L
  }
}
