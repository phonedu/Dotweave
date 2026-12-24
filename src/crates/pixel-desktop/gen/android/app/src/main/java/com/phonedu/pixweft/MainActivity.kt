package com.phonedu.pixweft

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.DocumentsContract
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.view.WindowCompat
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream

class MainActivity : TauriActivity() {
  private var appWebView: WebView? = null
  private var folderRequestId: String? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    appWebView = webView
    webView.addJavascriptInterface(SystemBarsBridge(), "pixweftSystemBars")
    webView.addJavascriptInterface(FolderBridge(), "pixweftFolder")
  }

  // Edge-to-edge makes the system bars transparent over the WebView; their icon
  // brightness must follow the app theme, not only the OS day/night setting.
  private inner class SystemBarsBridge {
    @JavascriptInterface
    fun setDark(dark: Boolean) {
      runOnUiThread {
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        controller.isAppearanceLightStatusBars = !dark
        controller.isAppearanceLightNavigationBars = !dark
      }
    }
  }

  // Android's WebView file chooser cannot pick a directory tree, so folder
  // import uses ACTION_OPEN_DOCUMENT_TREE. Only files under the user-chosen
  // tree are read; paths never come from JavaScript.
  private inner class FolderBridge {
    @JavascriptInterface
    fun pick(requestId: String) {
      runOnUiThread {
        if (folderRequestId != null) return@runOnUiThread
        folderRequestId = requestId
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        try {
          intent.putExtra(
            DocumentsContract.EXTRA_INITIAL_URI,
            DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:Download")
          )
        } catch (_: Exception) {
          // Some pickers ignore/reject the hint; the user can navigate manually.
        }
        try {
          launchActivityForResult(intent) { result ->
            val tree = if (result?.resultCode == Activity.RESULT_OK) result.data?.data else null
            if (tree == null) {
              finishFolderPick(JSONObject().put("cancelled", true))
              return@launchActivityForResult
            }
            Thread {
              try {
                val files = collectTree(tree)
                runOnUiThread { finishFolderPick(JSONObject().put("files", files)) }
              } catch (error: Exception) {
                runOnUiThread {
                  finishFolderPick(JSONObject().put("error", error.message ?: "读取文件夹失败"))
                }
              }
            }.start()
          }
        } catch (error: Exception) {
          finishFolderPick(JSONObject().put("error", error.message ?: "无法打开文件夹选择器"))
        }
      }
    }
  }

  private fun finishFolderPick(payload: JSONObject) {
    val requestId = folderRequestId ?: return
    folderRequestId = null
    val webView = appWebView
    val script = "window.__pixweftFolderResult && window.__pixweftFolderResult(" +
      JSONObject.quote(requestId) + ", " + JSONObject.quote(payload.toString()) + ")"
    runOnUiThread { webView?.evaluateJavascript(script, null) }
  }

  private fun collectTree(treeUri: Uri): JSONArray {
    val files = JSONArray()
    var totalBytes = 0L
    var count = 0
    val projection = arrayOf(
      DocumentsContract.Document.COLUMN_DOCUMENT_ID,
      DocumentsContract.Document.COLUMN_DISPLAY_NAME,
      DocumentsContract.Document.COLUMN_MIME_TYPE
    )

    fun walk(parentId: String, prefix: String, depth: Int) {
      if (depth > 32) return
      val childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentId)
      contentResolver.query(childrenUri, projection, null, null, null)?.use { cursor ->
        val idIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID)
        val nameIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME)
        val mimeIndex = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE)
        while (cursor.moveToNext()) {
          val id = cursor.getString(idIndex) ?: continue
          val name = cursor.getString(nameIndex) ?: continue
          val mime = cursor.getString(mimeIndex) ?: ""
          val path = if (prefix.isEmpty()) name else "$prefix/$name"
          if (mime == DocumentsContract.Document.MIME_TYPE_DIR) {
            walk(id, path, depth + 1)
            continue
          }
          val lower = name.lowercase()
          if (!lower.endsWith(".pxproj") || name.startsWith("._") || path.split('/').contains("__MACOSX")) {
            continue
          }
          if (count >= MAX_FOLDER_FILES) {
            throw IllegalStateException("文件夹中的工程数量超过上限（$MAX_FOLDER_FILES）")
          }
          val docUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, id)
          val input = contentResolver.openInputStream(docUri)
            ?: throw IllegalStateException("无法读取工程：$path")
          val bytes = input.use { stream ->
            val out = ByteArrayOutputStream()
            val buffer = ByteArray(64 * 1024)
            var read = stream.read(buffer)
            while (read >= 0) {
              if (read > 0) {
                out.write(buffer, 0, read)
                if (out.size().toLong() > MAX_FOLDER_FILE_BYTES) {
                  throw IllegalStateException("工程文件超过大小上限：$path")
                }
              }
              read = stream.read(buffer)
            }
            out.toByteArray()
          }
          totalBytes += bytes.size
          if (totalBytes > MAX_FOLDER_TOTAL_BYTES) {
            throw IllegalStateException("文件夹内工程总量超过上限")
          }
          files.put(JSONObject().put("path", path).put("data", Base64.encodeToString(bytes, Base64.NO_WRAP)))
          count += 1
        }
      }
    }

    val rootId = DocumentsContract.getTreeDocumentId(treeUri)
    walk(rootId, "", 0)
    return files
  }

  companion object {
    private const val MAX_FOLDER_FILES = 512
    private const val MAX_FOLDER_FILE_BYTES = 288L * 1024 * 1024
    private const val MAX_FOLDER_TOTAL_BYTES = 512L * 1024 * 1024
  }
}
