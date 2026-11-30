package com.openfantasia.app

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import com.openfantasia.protocol.DirectorBriefProposal
import com.openfantasia.protocol.DirectorChatMessage
import com.openfantasia.protocol.DirectorChatView

private val WritersRoomCard = Color(0xFF1C1823)
private val WritersRoomLine = Color(0xFF24202A)

/**
 * Writers' Room — out-of-character conversation with the Story's Director (docs/adr/0027).
 * Brainstorming never mutates the Story Path until the player reviews the synthesized proposal and taps Apply.
 */
@Composable fun DirectorChatScreen(
    view: DirectorChatView?,
    draft: String,
    busy: Boolean,
    canCommit: Boolean,
    back: () -> Unit,
    writeDraft: (String) -> Unit,
    send: (Boolean) -> Unit,
    propose: () -> Unit,
    commit: (summary: String, keepInMind: List<String>, thisScene: String?, scope: String) -> Unit,
    discard: () -> Unit,
    modifier: Modifier = Modifier,
    problem: String? = null,
    dismissProblem: () -> Unit = {}
) {
    val listState = rememberLazyListState()
    val messages = view?.messages.orEmpty()
    val hasDirectorReply = messages.any { it.role == "assistant" }
    val stale = view?.stale == true
    var editingProposal by remember(view?.proposal) { mutableStateOf(view?.proposal != null) }
    var confirmingDiscard by remember(view?.sessionID) { mutableStateOf(false) }

    LaunchedEffect(messages.size, messages.lastOrNull()?.text, busy) {
        val target = if (busy) messages.size else messages.lastIndex
        if (target >= 0) listState.animateScrollToItem(target)
    }

    Column(modifier.background(FantasiaBackstage)) {
        // Header
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                IconButton(onClick = back, modifier = Modifier.size(44.dp)) {
                    FantasiaIcon(FantasiaIconKind.Back, Modifier.size(20.dp), FantasiaText)
                }
                Column {
                    Text("Writers' Room", style = FantasiaType.header, color = FantasiaText)
                    Text(
                        if (view?.sceneOpen == true) "Talk to the Director · mid-scene" else "Talk to the Director · between scenes",
                        style = FantasiaType.caption,
                        color = FantasiaCaption
                    )
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                if (view?.sessionID != null) {
                    TextButton(
                        onClick = { if (messages.isNotEmpty()) confirmingDiscard = true else discard() },
                        enabled = !busy,
                        contentPadding = PaddingValues(horizontal = 10.dp)
                    ) {
                        Text("Discard", style = FantasiaType.meta, color = if (!busy) FantasiaSecondary else FantasiaDisabled)
                    }
                }
                Button(
                    onClick = {
                        if (view?.proposal != null) editingProposal = true else propose()
                    },
                    enabled = !busy && canCommit && hasDirectorReply && !stale,
                    modifier = Modifier.height(36.dp).testTag("director-apply-btn"),
                    shape = FantasiaShapes.round,
                    contentPadding = PaddingValues(horizontal = 14.dp)
                ) {
                    Text("Apply to Story", style = FantasiaType.meta, color = Color.White)
                }
            }
        }
        HorizontalDivider(color = WritersRoomLine)

        // Stale-session banner when the Story moved on after brainstorming started
        if (view?.stale == true) {
            Row(
                Modifier.fillMaxWidth().background(FantasiaFailureSurface).padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text("The Story moved on since this chat began.", style = FantasiaType.caption, color = FailureAmber, modifier = Modifier.weight(1f))
                TextButton(onClick = discard, enabled = !busy) {
                    Text("Start fresh", style = FantasiaType.meta, color = FailureAmber)
                }
            }
        }

        // Messages
        LazyColumn(
            state = listState,
            modifier = Modifier.weight(1f).fillMaxWidth(),
            contentPadding = PaddingValues(horizontal = 16.dp, vertical = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp)
        ) {
            if (messages.isEmpty()) {
                item(key = "empty") {
                    Column(
                        Modifier.fillMaxWidth().background(WritersRoomCard, RoundedCornerShape(16.dp))
                            .border(1.dp, WritersRoomLine, RoundedCornerShape(16.dp))
                            .padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Text("Co-author with the Director", style = FantasiaType.endedSceneTitle, color = FantasiaText)
                        Text(
                            "Discuss where the next scene or arc should go, remind the Story of canon facts or threads to keep active, and tap Apply to Story once you agree. Nothing changes in the Story until you apply.",
                            style = FantasiaType.caption,
                            color = FantasiaSecondary
                        )
                    }
                }
            }
            items(messages, key = { it.seq }) { msg ->
                DirectorBubble(msg)
            }
            if (busy) {
                item(key = "thinking") {
                    Row(
                        Modifier.fillMaxWidth().padding(vertical = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = FantasiaLabel)
                        Text("Director is thinking…", style = FantasiaType.caption, color = FantasiaSecondary)
                    }
                }
            }
        }

        HorizontalDivider(color = WritersRoomLine)
        // Composer bar
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 10.dp),
            verticalAlignment = Alignment.Bottom,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Box(
                Modifier.weight(1f)
                    .background(FantasiaBackground, FantasiaShapes.field)
                    .border(1.dp, FantasiaStrongLine, FantasiaShapes.field)
                    .padding(horizontal = 14.dp, vertical = 12.dp)
            ) {
                if (draft.isEmpty()) {
                    Text("Ask the Director or steer where this goes…", style = FantasiaType.direction, color = FantasiaCaption)
                }
                BasicTextField(
                    value = draft,
                    onValueChange = writeDraft,
                    enabled = !busy,
                    maxLines = 5,
                    textStyle = FantasiaType.direction.copy(color = FantasiaText),
                    cursorBrush = SolidColor(FantasiaLabel),
                    modifier = Modifier.fillMaxWidth().testTag("director-chat-input").semantics { contentDescription = "Message the Director" }
                )
            }
            Button(
                onClick = { send(false) },
                enabled = !busy && draft.isNotBlank(),
                modifier = Modifier.height(44.dp).testTag("director-chat-send"),
                shape = FantasiaShapes.round,
                contentPadding = PaddingValues(horizontal = 16.dp)
            ) {
                Text("Send", style = FantasiaType.button)
            }
        }
    }

    val proposal = view?.proposal
    if (editingProposal && proposal != null) {
        ProposalPreviewSheet(
            proposal = proposal,
            sceneOpen = view.sceneOpen,
            busy = busy,
            canCommit = canCommit && !stale,
            problem = problem,
            dismiss = { if (!busy) { dismissProblem(); editingProposal = false } },
            confirm = { summary, keepInMind, thisScene, scope ->
                commit(summary, keepInMind, thisScene, scope)
            }
        )
    }
    if (confirmingDiscard) {
        DaySheet("director-discard-sheet", dismiss = { confirmingDiscard = false }) {
            Text("Discard this Writers' Room chat?", style = FantasiaType.sheetTitle, color = FantasiaText)
            Text("The Story Path has not changed. This clears the current discussion so you can start fresh.", style = FantasiaType.caption, color = FantasiaSecondary)
            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End)) {
                TextButton(onClick = { confirmingDiscard = false }, modifier = Modifier.height(48.dp), shape = FantasiaShapes.round) {
                    Text("Keep chat", style = FantasiaType.plain, color = FantasiaSecondary)
                }
                Button(
                    onClick = { confirmingDiscard = false; discard() },
                    enabled = !busy,
                    modifier = Modifier.height(48.dp).testTag("confirm-director-discard"),
                    shape = FantasiaShapes.round,
                    contentPadding = PaddingValues(horizontal = 24.dp)
                ) {
                    Text("Discard", style = FantasiaType.button)
                }
            }
        }
    }
}

@Composable private fun DirectorBubble(msg: DirectorChatMessage) {
    val isPlayer = msg.role == "user"
    Column(
        Modifier.fillMaxWidth(),
        horizontalAlignment = if (isPlayer) Alignment.End else Alignment.Start
    ) {
        Text(
            if (isPlayer) "YOU" else "DIRECTOR",
            style = FantasiaType.meanwhileTag,
            color = if (isPlayer) FantasiaCaption else FantasiaLabel,
            modifier = Modifier.padding(horizontal = 4.dp, vertical = 3.dp)
        )
        Box(
            Modifier.widthIn(max = 320.dp)
                .background(if (isPlayer) FantasiaRaised else WritersRoomCard, RoundedCornerShape(14.dp))
                .border(1.dp, if (isPlayer) FantasiaStrongLine else WritersRoomLine, RoundedCornerShape(14.dp))
                .padding(horizontal = 14.dp, vertical = 11.dp)
        ) {
            Text(msg.text, style = FantasiaType.plain, color = FantasiaText)
        }
    }
}

@Composable private fun ProposalPreviewSheet(
    proposal: DirectorBriefProposal,
    sceneOpen: Boolean,
    busy: Boolean,
    canCommit: Boolean,
    problem: String?,
    dismiss: () -> Unit,
    confirm: (summary: String, keepInMind: List<String>, thisScene: String?, scope: String) -> Unit
) {
    var summary by remember(proposal) { mutableStateOf(proposal.summary) }
    var keepText by remember(proposal) { mutableStateOf(proposal.keepInMind.joinToString("\n")) }
    var thisScene by remember(proposal) { mutableStateOf(proposal.thisScene.orEmpty()) }
    var includeThisScene by remember(proposal) { mutableStateOf(sceneOpen && !proposal.thisScene.isNullOrBlank()) }

    DaySheet("director-proposal-sheet", dismiss = dismiss, draggable = false) {
        Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text("Apply to Story", style = FantasiaType.sheetTitle, color = FantasiaText)
                Text(
                    if (sceneOpen) "Saves onto this Path without resetting the current Scene's cache. The Director folds it into the Outline when this Scene ends."
                    else "Saves onto this Path and updates the Outline and Day View when ready.",
                    style = FantasiaType.caption,
                    color = FantasiaSecondary
                )
            }
            if (!problem.isNullOrBlank()) {
                Box(
                    Modifier.fillMaxWidth()
                        .background(FantasiaFailureSurface, RoundedCornerShape(10.dp))
                        .border(1.dp, FailureAmber, RoundedCornerShape(10.dp))
                        .padding(horizontal = 12.dp, vertical = 8.dp)
                ) {
                    Text(problem, style = FantasiaType.caption, color = FailureAmber)
                }
            }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Direction summary", style = FantasiaType.fieldLabel, color = FantasiaSecondary)
                BasicTextField(
                    value = summary,
                    onValueChange = { summary = it },
                    minLines = 2,
                    maxLines = 5,
                    textStyle = FantasiaType.direction.copy(color = FantasiaText),
                    cursorBrush = SolidColor(FantasiaLabel),
                    modifier = Modifier.fillMaxWidth().testTag("proposal-summary")
                        .background(FantasiaBackground, FantasiaShapes.field)
                        .border(1.dp, FantasiaStrongLine, FantasiaShapes.field)
                        .padding(horizontal = 14.dp, vertical = 12.dp)
                )
            }
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text("Keep in mind (one per line)", style = FantasiaType.fieldLabel, color = FantasiaSecondary)
                BasicTextField(
                    value = keepText,
                    onValueChange = { keepText = it },
                    minLines = 2,
                    maxLines = 5,
                    textStyle = FantasiaType.direction.copy(color = FantasiaText),
                    cursorBrush = SolidColor(FantasiaLabel),
                    modifier = Modifier.fillMaxWidth().testTag("proposal-keep")
                        .background(FantasiaBackground, FantasiaShapes.field)
                        .border(1.dp, FantasiaStrongLine, FantasiaShapes.field)
                        .padding(horizontal = 14.dp, vertical = 12.dp)
                )
            }
            if (sceneOpen) {
                Row(
                    Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    FilterChip(
                        selected = !includeThisScene,
                        onClick = { includeThisScene = false },
                        label = { Text("Next scenes & arc", style = FantasiaType.meta) }
                    )
                    FilterChip(
                        selected = includeThisScene,
                        onClick = { includeThisScene = true },
                        label = { Text("Also steer this scene", style = FantasiaType.meta) }
                    )
                }
                if (includeThisScene) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("This scene nudge", style = FantasiaType.fieldLabel, color = FantasiaSecondary)
                        BasicTextField(
                            value = thisScene,
                            onValueChange = { thisScene = it },
                            minLines = 2,
                            maxLines = 4,
                            textStyle = FantasiaType.direction.copy(color = FantasiaText),
                            cursorBrush = SolidColor(FantasiaLabel),
                            modifier = Modifier.fillMaxWidth().testTag("proposal-this-scene")
                                .background(FantasiaBackground, FantasiaShapes.field)
                                .border(1.dp, FantasiaStrongLine, FantasiaShapes.field)
                                .padding(horizontal = 14.dp, vertical = 12.dp)
                        )
                    }
                }
            }
            Row(Modifier.fillMaxWidth().padding(top = 4.dp), horizontalArrangement = Arrangement.spacedBy(10.dp, Alignment.End)) {
                TextButton(onClick = dismiss, enabled = !busy, modifier = Modifier.height(48.dp), shape = FantasiaShapes.round) {
                    Text("Keep discussing", style = FantasiaType.plain, color = if (!busy) FantasiaSecondary else FantasiaDisabled)
                }
                Button(
                    onClick = {
                        val scope = if (sceneOpen && includeThisScene && thisScene.isNotBlank()) "this_scene_and_future" else "future"
                        val keep = keepText.lines().map(String::trim).filter(String::isNotEmpty)
                        confirm(summary, keep, if (scope == "this_scene_and_future") thisScene else null, scope)
                    },
                    enabled = !busy && canCommit && summary.isNotBlank(),
                    modifier = Modifier.height(48.dp).testTag("confirm-director-commit"),
                    shape = FantasiaShapes.round,
                    contentPadding = PaddingValues(horizontal = 24.dp)
                ) {
                    if (busy) {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = Color.White)
                            Text("Applying…", style = FantasiaType.button)
                        }
                    } else {
                        Text("Apply", style = FantasiaType.button)
                    }
                }
            }
        }
    }
}
