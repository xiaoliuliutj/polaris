package dev.polaris.tianquan.ui

import android.Manifest
import android.content.ContentUris
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.LruCache
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/**
 * 相册多选图片选择器（勾选式，仿 iOS PHPicker 风格）：
 * 3 列网格 + 右上角勾选圈，单击只切换选中不预览；预览走底部「预览所选项目」。
 * 返回选中的图片 Uri 列表（按勾选顺序）。
 */

data class PickerImage(val id: Long, val uri: Uri, val name: String)

private fun requiredImagePermission(): String =
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) Manifest.permission.READ_MEDIA_IMAGES
    else Manifest.permission.READ_EXTERNAL_STORAGE

private fun queryPickerImages(context: Context, limit: Int = 800): List<PickerImage> {
    val out = ArrayList<PickerImage>()
    val projection = arrayOf(
        MediaStore.Images.Media._ID,
        MediaStore.Images.Media.DISPLAY_NAME,
        MediaStore.Images.Media.DATE_ADDED,
    )
    val sort = "${MediaStore.Images.Media.DATE_ADDED} DESC"
    runCatching {
        context.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
            projection, null, null, sort,
        )?.use { cursor ->
            val idCol = cursor.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
            val nameCol = cursor.getColumnIndexOrThrow(MediaStore.Images.Media.DISPLAY_NAME)
            while (cursor.moveToNext() && out.size < limit) {
                val id = cursor.getLong(idCol)
                out.add(
                    PickerImage(
                        id = id,
                        uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id),
                        name = cursor.getString(nameCol) ?: "image.jpg",
                    ),
                )
            }
        }
    }
    return out
}

/** 解码缩略图/预览图（最长边限制在 maxSize 像素内） */
private fun decodeSampled(context: Context, uri: Uri, maxSize: Int): ImageBitmap? {
    return runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            context.contentResolver.loadThumbnail(uri, android.util.Size(maxSize, maxSize), null)
        } else {
            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
            val longest = maxOf(bounds.outWidth, bounds.outHeight, 1)
            var sample = 1
            while (longest / sample > maxSize) sample *= 2
            val opts = BitmapFactory.Options().apply { inSampleSize = sample }
            context.contentResolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, opts) }
        }
    }.getOrNull()?.asImageBitmap()
}

private val thumbCache = LruCache<String, ImageBitmap>(80)

@Composable
private fun rememberThumb(uri: Uri, maxSize: Int): ImageBitmap? {
    val context = LocalContext.current
    val key = "$maxSize:$uri"
    var bitmap by remember(key) { mutableStateOf(thumbCache.get(key)) }
    LaunchedEffect(key) {
        if (bitmap == null) {
            val loaded = withContext(Dispatchers.IO) { decodeSampled(context, uri, maxSize) }
            if (loaded != null) {
                thumbCache.put(key, loaded)
                bitmap = loaded
            }
        }
    }
    return bitmap
}

@Composable
private fun PickerGridCell(image: PickerImage, selected: Boolean, onClick: () -> Unit) {
    val thumb = rememberThumb(image.uri, 320)
    Box(
        Modifier
            .aspectRatio(1f)
            .background(Color(0xFFE9E5DA))
            .clickable(onClick = onClick),
    ) {
        val b = thumb
        if (b != null) {
            Image(
                bitmap = b,
                contentDescription = image.name,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        }
        if (selected) Box(Modifier.fillMaxSize().background(Color(0x26123B2F)))
        // 右上角勾选圈：未选 = 半透明底 + 白圈；已选 = 主题绿实心 + 白勾
        Box(
            Modifier
                .align(Alignment.TopEnd)
                .padding(5.dp)
                .size(22.dp)
                .clip(CircleShape)
                .background(if (selected) JarvisGreen else Color(0x55000000))
                .border(1.5.dp, if (selected) JarvisGreen else Color.White, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            if (selected) {
                Text("✓", color = Color.White, fontSize = 12.sp, fontWeight = FontWeight.Bold, lineHeight = 12.sp)
            }
        }
    }
}

@Composable
private fun SelectedPreview(images: List<PickerImage>, onClose: () -> Unit) {
    val context = LocalContext.current
    val pagerState = rememberPagerState(pageCount = { images.size })
    Box(Modifier.fillMaxSize().background(Color.Black)) {
        HorizontalPager(state = pagerState, modifier = Modifier.fillMaxSize()) { page ->
            val img = images.getOrNull(page) ?: return@HorizontalPager
            var full by remember(img.uri) { mutableStateOf<ImageBitmap?>(null) }
            LaunchedEffect(img.uri) {
                full = withContext(Dispatchers.IO) { decodeSampled(context, img.uri, 1600) }
            }
            Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                val b = full
                if (b != null) {
                    Image(
                        bitmap = b,
                        contentDescription = img.name,
                        contentScale = ContentScale.Fit,
                        modifier = Modifier.fillMaxSize(),
                    )
                } else {
                    Text("加载中…", color = Color.White.copy(alpha = 0.7f), fontSize = 13.sp)
                }
            }
        }
        Text(
            "关闭",
            color = Color.White,
            fontSize = 14.sp,
            modifier = Modifier
                .align(Alignment.TopStart)
                .statusBarsPadding()
                .padding(10.dp)
                .clip(RoundedCornerShape(8.dp))
                .clickable { onClose() }
                .padding(horizontal = 10.dp, vertical = 6.dp),
        )
        Text(
            "${pagerState.currentPage + 1}/${images.size}",
            color = Color.White.copy(alpha = 0.85f),
            fontSize = 13.sp,
            modifier = Modifier.align(Alignment.TopCenter).statusBarsPadding().padding(top = 16.dp),
        )
    }
}

@Composable
private fun EmptyPermissionState(onGrant: () -> Unit) {
    Column(
        Modifier.fillMaxSize().padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("需要相册权限才能选择图片", color = JarvisMuted, fontSize = 13.sp)
        Spacer(Modifier.height(12.dp))
        PrimaryButton(text = "授权访问相册", onClick = onGrant)
    }
}

@Composable
fun ImagePickerDialog(
    maxCount: Int,
    onDismiss: () -> Unit,
    onPicked: (List<Uri>) -> Unit,
) {
    val context = LocalContext.current
    val limit = maxCount.coerceAtLeast(1)
    var granted by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, requiredImagePermission()) == PackageManager.PERMISSION_GRANTED,
        )
    }
    val permissionLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { ok ->
        granted = ok
        if (!ok) showToast(context, "需要相册权限才能选择图片")
    }
    var images by remember { mutableStateOf<List<PickerImage>?>(null) }
    LaunchedEffect(granted) {
        if (granted && images == null) {
            images = withContext(Dispatchers.IO) { queryPickerImages(context) }
        }
    }
    LaunchedEffect(Unit) {
        if (!granted) permissionLauncher.launch(requiredImagePermission())
    }

    var selected by remember { mutableStateOf(listOf<PickerImage>()) }
    var previewOpen by remember { mutableStateOf(false) }

    fun toggle(img: PickerImage) {
        val exists = selected.any { it.id == img.id }
        if (exists) {
            selected = selected.filterNot { it.id == img.id }
        } else if (selected.size >= limit) {
            showToast(context, "最多还能选 $limit 张")
        } else {
            selected = selected + img
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        // decorFitsSystemWindows 必须显式关掉：默认 true 时系统会把 insets 吃掉，
        // 下面的 safeDrawing 内边距全是 0，底部按钮还是会掉到系统栏/屏幕外
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false),
    ) {
        Box(Modifier.fillMaxSize().background(JarvisCanvas)) {
            // 对话框窗口是 edge-to-edge 的：内容避让状态栏 / 导航栏 / 输入法，底部「添加」按钮才点得到
            Column(Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing)) {
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "取消",
                        color = JarvisGreenSoft,
                        fontSize = 15.sp,
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable { onDismiss() }
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                    Spacer(Modifier.weight(1f))
                    Text("选择图片", color = JarvisText, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                    Spacer(Modifier.weight(1f))
                    // 占位保持标题居中
                    Text(
                        "取消",
                        color = Color.Transparent,
                        fontSize = 15.sp,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
                Box(Modifier.fillMaxWidth().weight(1f)) {
                    val list = images
                    when {
                        !granted -> EmptyPermissionState(onGrant = { permissionLauncher.launch(requiredImagePermission()) })
                        list == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text("正在读取相册…", color = JarvisMuted, fontSize = 13.sp)
                        }
                        list.isEmpty() -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Text("相册里还没有图片", color = JarvisMuted, fontSize = 13.sp)
                        }
                        else -> LazyVerticalGrid(
                            columns = GridCells.Fixed(3),
                            modifier = Modifier.fillMaxSize(),
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                            contentPadding = PaddingValues(2.dp),
                        ) {
                            items(list, key = { it.id }) { img ->
                                PickerGridCell(
                                    image = img,
                                    selected = selected.any { it.id == img.id },
                                    onClick = { toggle(img) },
                                )
                            }
                        }
                    }
                }
                Box(Modifier.fillMaxWidth().height(1.dp).background(JarvisLine))
                Row(
                    Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    val canPreview = selected.isNotEmpty()
                    Text(
                        "预览所选项目",
                        color = if (canPreview) JarvisGreenSoft else JarvisMuted.copy(alpha = 0.5f),
                        fontSize = 13.sp,
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = canPreview) { previewOpen = true }
                            .padding(horizontal = 4.dp, vertical = 6.dp),
                    )
                    Spacer(Modifier.weight(1f))
                    val enabled = selected.isNotEmpty()
                    val shape = RoundedCornerShape(999.dp)
                    Box(
                        Modifier
                            .clip(shape)
                            .background(if (enabled) JarvisGreen else Color(0xFFC9CFCB))
                            .clickable(enabled = enabled) { onPicked(selected.map { it.uri }) }
                            .padding(horizontal = 16.dp, vertical = 8.dp),
                    ) {
                        Text(
                            "添加 (${selected.size}/$limit)",
                            color = JarvisCream,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                }
            }

            if (previewOpen && selected.isNotEmpty()) {
                SelectedPreview(images = selected, onClose = { previewOpen = false })
            }
        }
    }
}
