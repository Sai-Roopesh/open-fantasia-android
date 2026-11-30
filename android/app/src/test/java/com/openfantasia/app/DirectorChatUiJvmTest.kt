package com.openfantasia.app

import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createComposeRule
import com.openfantasia.protocol.DirectorBriefProposal
import com.openfantasia.protocol.DirectorChatMessage
import com.openfantasia.protocol.DirectorChatView
import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricScenarioRunner::class)
@GraphicsMode(GraphicsMode.Mode.NATIVE)
@Config(sdk = [35], qualifiers = "w390dp-h844dp")
class DirectorChatUiJvmTest {
    @get:Rule val compose = createComposeRule()

    @Test fun proposalPreviewSheetRendersAndCommitsWithoutNestedScrollCrash() {
        var committed: Triple<String, List<String>, String>? = null
        val view = DirectorChatView(
            storyID = "story",
            pathID = "path",
            headEntryID = "head",
            sceneOpen = false,
            sessionID = "dc-1",
            stale = false,
            messages = listOf(
                DirectorChatMessage(seq = 1, role = "user", text = "Keep the ten years weighty.", createdAt = "2026-11-30T12:00:00Z"),
                DirectorChatMessage(seq = 2, role = "assistant", text = "Agreed — I'll keep that tension grounded.", createdAt = "2026-11-30T12:00:15Z")
            ),
            proposal = DirectorBriefProposal(
                summary = "Keep the ten-year history understated rather than melodramatic.",
                keepInMind = listOf("Let Sirisha hold her composure", "Don't rush reconciliation"),
                thisScene = null
            ),
            traceID = "trace"
        )
        compose.setContent {
            FantasiaTheme {
                DirectorChatScreen(
                    view = view,
                    draft = "",
                    busy = false,
                    canCommit = true,
                    back = {},
                    writeDraft = {},
                    send = {},
                    propose = {},
                    commit = { summary, keep, _, scope -> committed = Triple(summary, keep, scope) },
                    discard = {}
                )
            }
        }
        compose.onNodeWithTag("director-proposal-sheet").assertIsDisplayed()
        compose.onNodeWithTag("proposal-summary").assertTextContains("Keep the ten-year history understated rather than melodramatic.")
        compose.onNodeWithTag("confirm-director-commit").performClick()
        compose.runOnIdle {
            assertEquals(
                Triple(
                    "Keep the ten-year history understated rather than melodramatic.",
                    listOf("Let Sirisha hold her composure", "Don't rush reconciliation"),
                    "future"
                ),
                committed
            )
        }
    }
}
