package com.openfantasia.app

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.lifecycle.Lifecycle
import kotlinx.coroutines.launch

@Composable fun FantasiaApp(model: FantasiaModel, scanner: PairingScanner, portrait: (String) -> PortraitSource? = { null }, moveSent: () -> Unit = {},
    portraitPicker: PortraitPicker = PortraitPicker { null }) {
    val state by model.state.collectAsStateWithLifecycle()
    val scope = rememberCoroutineScope()
    val personActions = PersonActions(enabled = state.canChangePath, groups = state.people?.groups, loadGroups = model::loadPeople,
        edit = model::editPerson, setLead = model::setLead, setGroup = model::setPersonGroup, newGroup = model::newGroup,
        replacePortrait = { name -> scope.launch { portraitPicker.pick()?.let { model.replacePortrait(name, it) } } })
    val storyActions = StoryActions(premise = model::savePremise, style = model::saveStyle, world = model::saveWorld, clock = model::saveClock,
        arc = model::saveArc, dropArc = model::dropArc, landmark = model::saveLandmark, dropLandmark = model::dropLandmark, place = model::savePlace,
        taste = model::rewordTaste, brief = model::saveBrief)
    BackHandler(enabled = state.scene == null && state.showingModels) { model.closeModels() }
    BackHandler(enabled = state.scene != null) {
        when {
            state.readingScene != null -> model.closePastScene()
            state.showingPaths -> model.closePaths()
            state.showingJournal -> model.closeJournal()
            state.showingStory -> model.closeStoryScreen()
            state.showingWorld -> model.closeWorld()
            state.showingDirectorChat -> model.closeDirectorChat()
            state.showingBackstage -> model.closeBackstage()
            else -> model.home()
        }
    }
    LifecycleEventEffect(Lifecycle.Event.ON_START) { model.resume() }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { model.pause() }
    FantasiaTheme {
        Surface(Modifier.fillMaxSize(), color = FantasiaBackground) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
                state.problem?.let { problem ->
                    Row(
                        Modifier.fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 6.dp)
                            .background(FantasiaFailureSurface, RoundedCornerShape(10.dp))
                            .border(1.dp, FailureAmber, RoundedCornerShape(10.dp))
                            .padding(start = 12.dp, end = 4.dp, top = 6.dp, bottom = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(problem.reason, style = FantasiaType.caption, color = FailureAmber)
                            problem.traceID?.let { Text("Trace id: $it", style = FantasiaType.small, color = FailureAmber) }
                        }
                        if (!problem.needsUpdate) {
                            TextButton(onClick = model::dismissProblem, contentPadding = PaddingValues(horizontal = 8.dp)) {
                                Text("Dismiss", style = FantasiaType.meta, color = FailureAmber)
                            }
                        }
                    }
                }
                if (!state.paired) PairScreen(loading = state.loading, scan = { model.pair(scanner) }, modifier = Modifier.weight(1f))
                else if (state.scene != null) {
                    val scene = state.scene!!
                    val scrollState = key(scene.storyID) { rememberSceneScrollState() }
                    val focusManager = LocalFocusManager.current
                    if (state.readingScene != null) {
                        PastSceneScreen(state.readingScene!!, state.pastScene, scene.playerCharacter,
                            scene.scene.number, model::closePastScene, Modifier.weight(1f), pathsEnabled = state.canChangePath,
                            rewind = model::rewind, tryAnotherWay = model::tryAnotherWay, edit = model::edit)
                        if (state.pastSceneLoading) {
                            Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                                CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                            }
                        }
                    } else if (state.showingWorld) {
                        val editing = state.editing
                        val page = state.personPage
                        when {
                            editing != null -> PersonEditor(editing, scene.playerCharacter, state.canChangePath, portraitPicker::pick, cancel = model::closeEditor,
                                save = model::savePerson, modifier = Modifier.weight(1f))
                            page != null -> {
                                BackHandler { model.closePersonPage() }
                                PersonPage(page.page(), portrait, personActions, back = model::closePersonPage, backLabel = "Back to everyone", modifier = Modifier.weight(1f))
                            }
                            state.showingEveryone -> {
                                BackHandler { model.closeEveryone() }
                                EveryoneScreen(state.people, portrait, state.canChangePath, back = model::closeEveryone, add = model::newPerson,
                                    open = model::openPersonPage, modifier = Modifier.weight(1f))
                            }
                            else -> WorldScreen(state.world, portrait, back = model::closeWorld, actions = personActions, add = model::newPerson,
                                everyone = model::openEveryone, modifier = Modifier.weight(1f))
                        }
                    } else if (state.showingJournal) {
                        JournalScreen(state.journal, back = model::closeJournal, modifier = Modifier.weight(1f), open = { number ->
                            if (number == scene.scene.number) model.closeJournal() else model.openPastScene(number)
                        })
                    } else if (state.showingDirectorChat) {
                        DirectorChatScreen(
                            view = state.directorChat,
                            draft = state.directorChatDraft,
                            busy = state.directorChatBusy,
                            canCommit = state.canChangePath && !scene.replyComing,
                            back = model::closeDirectorChat,
                            writeDraft = model::writeDirectorChatDraft,
                            send = model::sendDirectorMessage,
                            propose = model::proposeDirectorBrief,
                            commit = model::commitDirectorChat,
                            discard = model::discardDirectorChat,
                            modifier = Modifier.weight(1f),
                            problem = state.problem?.reason,
                            dismissProblem = model::dismissProblem
                        )
                    } else if (state.showingBackstage) {
                        BackstageScreen(state.backstage, firstName(scene.playerCharacter), state.canChangePath, back = model::closeBackstage,
                            removeTaste = model::removeTaste, modifier = Modifier.weight(1f), reword = { scope, line -> model.openStoryEditor(StoryEdit.Taste(line, scope)) },
                            brief = scene.brief, editBrief = { model.openStoryEditor(StoryEdit.Brief(scene.brief.more, scene.brief.less)) },
                            besideEnabled = state.canChangeBeside, note = state.noteDraft, writeNote = model::writeNote, sendNote = model::sendNote,
                            deleteNote = model::deleteNote, editNote = model::editNote, openDirector = model::openDirectorChat)
                    } else if (state.showingStory) {
                        StoryScreen(state.story, state.canChangePath, back = model::closeStoryScreen, edit = model::openStoryEditor,
                            setLength = model::setReplyLength, modifier = Modifier.weight(1f))
                    } else if (state.showingPaths) {
                        PathsScreen(state.paths, state.canChangePath, model::closePaths, model::openPath, model::renamePath,
                            model::deletePath, model::clearPaths, startAgain = { model.tryAnotherWay(null) }, modifier = Modifier.weight(1f))
                    } else {
                        SceneScreen(scene, portrait, Modifier.weight(1f), controlsEnabled = state.canChangeScene,
                            openPaths = model::openPaths, openWorld = model::openWorld, openJournal = model::openJournal, openBackstage = model::openBackstage, openStory = model::openStoryScreen, pathsEnabled = state.canChangePath, rewind = model::rewind, tryAnotherWay = model::tryAnotherWay,
                            edit = model::edit,
                            focus = model::focus, redo = model::redo, models = state.models, loadModels = model::loadModels, choose = model::choose, problem = state.problem?.reason, dismissPreviously = model::dismissPreviously, back = model::home, awaitingReply = state.replyComing,
                            openPastScene = { focusManager.clearFocus(); model.openPastScene(it) }, scrollState = scrollState,
                            storyTitle = state.stories.firstOrNull { it.id == scene.storyID }?.title ?: scene.scene.title,
                            sceneEndFailure = { SceneEndFailureContent(state, it, model::retrySceneEnd, model::loadModels) },
                            react = model::react, reaction = state.shownReaction, reactEnabled = state.canReact,
                            failure = { ReplyFailure(state, model::retryReply, model::loadModels, discardMove = model::discardMove, editMove = model::edit) })
                        if (state.sceneEndDone) {
                            if (scene.dayView == null) HorizontalDivider(color = FantasiaHeaderLine)
                            Column(Modifier.padding(start = 16.dp, end = 16.dp, top = if (scene.dayView == null) 10.dp else 4.dp, bottom = if (scene.dayView == null) 18.dp else 24.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                if (scene.dayView == null && scene.turn.kind != com.openfantasia.protocol.TurnStateKind.Failed) {
                                    SceneControls(scene, state.canChangeScene, model::endScene, model::linger, model::setReplyLength, model::openDirectorChat)
                                } else if (scene.dayView != null && scene.turn.kind != com.openfantasia.protocol.TurnStateKind.Failed) {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        OutlinedButton(
                                            onClick = model::openDirectorChat,
                                            enabled = state.canChangePath && !scene.replyComing,
                                            modifier = Modifier.height(36.dp),
                                            shape = FantasiaShapes.round,
                                            border = androidx.compose.foundation.BorderStroke(1.dp, if (state.canChangePath && !scene.replyComing) FantasiaStrongLine else FantasiaLine),
                                            contentPadding = PaddingValues(horizontal = 12.dp)
                                        ) {
                                            Text("Talk to Director", style = FantasiaType.meta, color = if (state.canChangePath && !scene.replyComing) FantasiaSecondary else FantasiaDisabled)
                                        }
                                        ReplyLengthSegmentedPill(
                                            length = scene.replyLength ?: com.openfantasia.protocol.Length.Full,
                                            enabled = state.canChangePath && !scene.replyComing,
                                            choose = model::setReplyLength
                                        )
                                    }
                                }
                                MoveComposer(state, model::writeMove, send = { model.sendMove(); moveSent() }, stop = model::cancelReply)
                            }
                        }
                    }
                }
                else if (state.showingModels) {
                    ModelsScreen(state.models, enabled = state.reachable, back = model::closeModels, setJob = model::setJobModel, setBackup = model::setJobBackup,
                        setActor = { storyID, choice -> model.setActor(storyID, choice) }, setEditorEnabled = model::setEditorEnabled,
                        setRephraserEnabled = model::setRephraserEnabled, modifier = Modifier.weight(1f))
                }
                else {
                    HomeScreen(state, model::openStory, Modifier.weight(1f), openModels = model::openModels)
                }
                state.storyEditing?.let { editing ->
                    // A lesson of Taste lives beside the Story, not on the Path (docs/adr/0020).
                    StoryEditor(editing, state.story, if (editing.target is StoryEdit.Taste) state.canChangeBeside else state.canChangePath,
                        storyActions, dismiss = model::closeStoryEditor)
                }
                if (state.loading) {
                    Box(Modifier.fillMaxWidth().padding(vertical = 8.dp), contentAlignment = Alignment.Center) {
                        CircularProgressIndicator(Modifier.size(24.dp), strokeWidth = 2.dp)
                    }
                }
            }
        }
    }
}
