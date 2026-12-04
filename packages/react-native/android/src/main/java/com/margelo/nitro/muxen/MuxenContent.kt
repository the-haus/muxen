package com.margelo.nitro.muxen

import android.content.Context
import android.net.Uri
import androidx.annotation.Keep
import com.margelo.nitro.NitroModules

/**
 * Opens content:// URIs (the photo picker, MediaStore, the Storage Access
 * Framework) for the C++ side: it reads the file descriptor directly, so a
 * picked video is never copied. Called through JNI from HybridMuxen.
 */
@Keep
object MuxenContent {
  private fun context(): Context {
    NitroModules.applicationContext?.let { return it.applicationContext }
    // Before Nitro's module is created: the process's Application.
    val app = Class.forName("android.app.ActivityThread").getMethod("currentApplication").invoke(null) as? Context
    return app ?: throw IllegalStateException("no Android context yet")
  }

  /** A file descriptor the caller owns (and closes), open for reading. */
  @JvmStatic
  @Keep
  fun openFd(uri: String): Int {
    val pfd = context().contentResolver.openFileDescriptor(Uri.parse(uri), "r")
      ?: throw java.io.FileNotFoundException("the provider returned nothing for $uri")
    return pfd.detachFd()
  }
}
