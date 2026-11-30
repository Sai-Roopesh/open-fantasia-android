package com.openfantasia.app

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.openfantasia.protocol.PathCard
import com.openfantasia.protocol.PathsView
import java.time.Instant

private val FantasiaCurrentPath = Color(0xFF211B33)
private val PathBadgeGround = Color(0xFF2B2342)

/**
 * Redesigned Paths / Branches screen (docs/adr/0028):
 * - Full-width, non-crushing cards readable at any branch depth.
 * - Shows where each branch forked and a short quote of the diverging Move/Reply so branches are immediately recognizable.
 * - Separates Active / Saved Branches from a collapsed "Rewind archive" drawer with 1-tap Clear.
 */
@Composable fun PathsScreen(
    paths: PathsView?,
    enabled: Boolean,
    back: () -> Unit,
    open: (String) -> Unit,
    rename: (String, String) -> Unit,
    delete: (String) -> Unit,
    clear: () -> Unit,
    startAgain: () -> Unit,
    modifier: Modifier = Modifier,
    now: Instant = Instant.now()
) {
    var renaming by remember { mutableStateOf<PathCard?>(null) }
    var deleting by remember { mutableStateOf<PathCard?>(null) }
    var showArchive by remember { mutableStateOf(false) }

    Column(modifier) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(2.dp)
        ) {
            IconButton(onClick = back, modifier = Modifier.size(44.dp).semantics { contentDescription = "Back to the Scene" }) {
                FantasiaIcon(FantasiaIconKind.Back, Modifier.size(22.dp))
            }
            Text("Paths", modifier = Modifier.weight(1f), style = FantasiaType.pathsTitle)
        }
        HorizontalDivider(color = FantasiaHeaderLine)
        if (paths == null) {
            Box(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        } else {
            val allCards = remember(paths.rows) {
                paths.rows.mapNotNull { it.path }.distinctBy { it.id }
            }
            val activeBranches = remember(allCards) {
                allCards
                    .filter { it.archived != true }
                    .sortedWith(compareByDescending<PathCard> { it.current }.thenByDescending { it.playedAt })
            }
            val archivedRewinds = remember(allCards) {
                allCards
                    .filter { it.archived == true }
                    .sortedByDescending { it.playedAt }
            }

            LazyColumn(
                Modifier.weight(1f).testTag("paths"),
                contentPadding = PaddingValues(horizontal = 16.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                if (activeBranches.isNotEmpty()) {
                    item(key = "active-header") {
                        Text(
                            if (activeBranches.size == 1) "CURRENT PATH" else "BRANCHES (${activeBranches.size})",
                            style = FantasiaType.sectionLabel,
                            color = FantasiaCaption
                        )
                    }
                    items(activeBranches, key = { it.id }) { card ->
                        PathCardView(card, enabled, now, open, rename = { renaming = it }, delete = { deleting = it })
                    }
                }

                if (archivedRewinds.isNotEmpty() || paths.clearable > 0) {
                    item(key = "archive-drawer") {
                        Column(
                            Modifier.fillMaxWidth().padding(top = 6.dp)
                                .background(FantasiaFolded, RoundedCornerShape(16.dp))
                                .border(1.dp, FantasiaLine, RoundedCornerShape(16.dp))
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(10.dp)
                        ) {
                            Row(
                                Modifier.fillMaxWidth()
                                    .clickable(role = Role.Button) { showArchive = !showArchive },
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween
                            ) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Text(
                                        "Rewind archive (${maxOf(archivedRewinds.size.toLong(), paths.clearable)})",
                                        style = FantasiaType.metadata.copy(fontWeight = FontWeight.SemiBold),
                                        color = FantasiaText
                                    )
                                    Text(
                                        if (showArchive) "Tap to collapse" else "Older rewound timelines kept out of the way",
                                        style = FantasiaType.small,
                                        color = FantasiaCaption
                                    )
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                                    if (paths.clearable > 0) {
                                        TextButton(onClick = clear, enabled = enabled, contentPadding = PaddingValues(horizontal = 10.dp)) {
                                            Text("Clear", style = FantasiaType.meta, color = if (enabled) FailureAmber else FantasiaDisabled)
                                        }
                                    }
                                    FantasiaIcon(
                                        if (showArchive) FantasiaIconKind.ChevronDown else FantasiaIconKind.ChevronRight,
                                        Modifier.size(16.dp),
                                        FantasiaSecondary
                                    )
                                }
                            }
                            if (showArchive) {
                                archivedRewinds.forEach { card ->
                                    PathCardView(card, enabled, now, open, rename = { renaming = it }, delete = { deleting = it })
                                }
                            }
                        }
                    }
                }

                item(key = "actions") {
                    Column(Modifier.fillMaxWidth().padding(top = 12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(
                            onClick = startAgain,
                            enabled = enabled,
                            modifier = Modifier.fillMaxWidth().height(48.dp),
                            shape = FantasiaShapes.round,
                            border = BorderStroke(1.dp, FantasiaStrongLine),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = FantasiaText)
                        ) {
                            Text("Start again from the beginning", style = FantasiaType.plain)
                        }
                    }
                }
            }
        }
    }
    renaming?.let { card ->
        var name by remember(card.id) { mutableStateOf(card.title) }
        DaySheet("rename-sheet", dismiss = { renaming = null }, draggable = false) {
            Text("Rename this Path", style = FantasiaType.sheetTitle)
            BasicTextField(value = name, onValueChange = { name = it }, singleLine = true,
                textStyle = FantasiaType.direction.copy(color = FantasiaText), cursorBrush = SolidColor(FantasiaLabel),
                modifier = Modifier.fillMaxWidth().testTag("path-name").semantics { contentDescription = "The Path's name" }
                    .background(FantasiaBackground, FantasiaShapes.field).border(1.dp, FantasiaStrongLine, FantasiaShapes.field)
                    .padding(horizontal = 14.dp, vertical = 12.dp))
            Text("Left empty, it is called by its newest Scene.", style = FantasiaType.caption, color = FantasiaCaption)
            SheetButtons("Save", Modifier.testTag("confirm-rename"), enabled = enabled, back = { renaming = null }) { renaming = null; rename(card.id, name.trim()) }
        }
    }
    deleting?.let { card ->
        DaySheet("delete-sheet", dismiss = { deleting = null }) {
            Text("Delete ${card.title}?", style = FantasiaType.sheetTitle)
            Text("Its Scenes go with it. The Path you are on stays as it is.", style = FantasiaType.caption, color = FantasiaCaption)
            SheetButtons("Delete", Modifier.testTag("confirm-delete"), enabled = enabled, back = { deleting = null }) { deleting = null; delete(card.id) }
        }
    }
}

@Composable private fun SheetButtons(action: String, modifier: Modifier, enabled: Boolean = true, back: () -> Unit, go: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End)) {
        TextButton(onClick = back, modifier = Modifier.height(48.dp), shape = FantasiaShapes.round,
            contentPadding = PaddingValues(horizontal = 20.dp)) { Text("Back", style = FantasiaType.plain, color = FantasiaSecondary) }
        Button(onClick = go, enabled = enabled, modifier = modifier.height(48.dp), shape = FantasiaShapes.round,
            contentPadding = PaddingValues(horizontal = 22.dp)) { Text(action, style = FantasiaType.button) }
    }
}

private fun originBadge(card: PathCard): Pair<String, Color> = when (card.origin) {
    "main" -> "MAIN" to FantasiaLabel
    "tried" -> "BRANCHED" to FantasiaSeen
    "edited" -> "EDITED" to FantasiaTold
    "beginning" -> "RESTARTED" to FantasiaRumour
    "set_aside" -> "REWOUND" to FantasiaCaption
    else -> (if (card.current) "CURRENT" else "BRANCH") to (if (card.current) FantasiaLabel else FantasiaSeen)
}

@Composable private fun PathCardView(
    card: PathCard,
    enabled: Boolean,
    now: Instant,
    open: (String) -> Unit,
    rename: (PathCard) -> Unit,
    delete: (PathCard) -> Unit
) {
    val shape = RoundedCornerShape(16.dp)
    val (originText, originColor) = originBadge(card)
    val preview = card.forkSnippet ?: card.latestSnippet
    Column(
        Modifier.fillMaxWidth()
            .background(if (card.current) FantasiaCurrentPath else FantasiaSurface, shape)
            .border(1.dp, if (card.current) FantasiaAccent else FantasiaLine, shape)
            .clickable(enabled = enabled && !card.current, role = Role.Button, onClickLabel = "Go to this Path") { open(card.id) }
            .padding(14.dp)
            .testTag("path-${card.id}"),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Row(
            Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            if (card.current) {
                Text(
                    "CURRENT",
                    style = FantasiaType.meanwhileTag,
                    color = Color.White,
                    modifier = Modifier.background(FantasiaAccent, RoundedCornerShape(8.dp)).padding(horizontal = 8.dp, vertical = 2.dp)
                )
            }
            Text(
                originText,
                style = FantasiaType.meanwhileTag,
                color = originColor,
                modifier = Modifier.background(PathBadgeGround, RoundedCornerShape(8.dp)).padding(horizontal = 8.dp, vertical = 2.dp)
            )
            Spacer(Modifier.weight(1f))
            if (!card.current) {
                Text("played ${playedAgo(card.playedAt, now)}", style = FantasiaType.small, color = FantasiaCaption)
            }
        }
        Text(card.title, style = FantasiaType.pathTitle, color = FantasiaText)
        card.forkScene?.let { fork ->
            Text("Branched at $fork", style = FantasiaType.small, color = FantasiaSecondary)
        }
        preview?.let { quote ->
            Text(
                "“$quote”",
                style = FantasiaType.meta.copy(fontFamily = Literata, fontStyle = FontStyle.Italic, lineHeight = 19.sp),
                color = FantasiaProse,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis
            )
        }
        Text(card.detail, style = FantasiaType.meta, color = FantasiaSecondary)
        Row(Modifier.padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            if (!card.current) {
                Button(
                    onClick = { open(card.id) },
                    enabled = enabled,
                    modifier = Modifier.height(36.dp),
                    shape = FantasiaShapes.round,
                    contentPadding = PaddingValues(horizontal = 14.dp)
                ) { Text("Open", style = FantasiaType.meta, color = Color.White) }
            }
            PathButton("Rename", enabled) { rename(card) }
            if (card.canDelete) PathButton("Delete", enabled) { delete(card) }
        }
    }
}

@Composable private fun PathButton(label: String, enabled: Boolean, onClick: () -> Unit) {
    CompositionLocalProvider(LocalMinimumInteractiveComponentSize provides 0.dp) {
        OutlinedButton(onClick = onClick, enabled = enabled, modifier = Modifier.height(36.dp), shape = FantasiaShapes.round,
            border = BorderStroke(1.dp, FantasiaStrongLine), contentPadding = PaddingValues(horizontal = 14.dp),
            colors = ButtonDefaults.outlinedButtonColors(contentColor = FantasiaText)) { Text(label, style = FantasiaType.meta) }
    }
}
