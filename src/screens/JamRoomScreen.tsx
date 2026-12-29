import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { FlatList, Image, ScrollView, Share, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { API } from '../api';
import Button from '../components/Button';
import { glassStyles } from '../components/GlassHeader';
import JamAddSongs from '../components/JamAddSongs';
import JamChat from '../components/JamChat';
import TouchableScale from '../components/TouchableScale';
import { useAppDialog } from '../context/DialogContext';
import { useJam, type JamTrack } from '../context/JamContext';
import { usePlayerSummary } from '../context/PlayerContext';
import { useTheme } from '../context/ThemeContext';
import { useScreenStatusBar } from '../hooks/useScreenStatusBar';
import { haptic } from '../services/haptics';
import { createJamInviteLink } from '../services/jamLinks';
import { trackIds } from '../services/ytmusic';
import { ACCENT_FILL, ACCENT_RED, GX_DARK, GX_LIGHT, GX_TYPE, ON_ACCENT, PAGE_GUTTER, PLAYING_ACCENT, SUCCESS, type GXColors } from '../theme/groovix';

/** One queued song. Memoized: the room polls every second, rows only redraw when they change. */
const QueueRow = React.memo(function QueueRow({ item, playing, voted, canRemove, onPlay, onVote, onRemove, c }: {
    item: JamTrack; playing: boolean; voted: boolean; canRemove: boolean; c: GXColors;
    /** Host only: guests can't change the song, so their rows aren't buttons. */
    onPlay?: (id: string) => void;
    onVote: (id: string) => void;
    onRemove: (id: string) => void;
}) {
    const song = (
        <>
            <Image source={{ uri: API.getCoverUrl(item.track.album?.cover, 160) }} style={[styles.queueArt, { backgroundColor: c.surfaceVariant }]} />
            <View style={styles.queueCopy}>
                <Text style={[GX_TYPE.titleMedium, { color: playing ? PLAYING_ACCENT : c.onBackground }]} numberOfLines={1}>{item.track.title}</Text>
                <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]} numberOfLines={1}>{item.track.artist?.name} · {item.addedBy}</Text>
            </View>
        </>
    );
    return (
        <View style={styles.queueRow}>
            {onPlay && !playing
                ? <TouchableScale style={styles.queueSong} activeScale={0.985} onPress={() => onPlay(item.id)} accessibilityRole="button" accessibilityLabel={`Play ${item.track.title} for everyone`}>{song}</TouchableScale>
                : <View style={styles.queueSong}>{song}</View>}
            <TouchableScale style={[styles.vote, { backgroundColor: voted ? c.primary : c.control }]} onPress={() => { haptic('select'); onVote(item.id); }} accessibilityRole="button" accessibilityState={{ selected: voted }} accessibilityLabel={`${voted ? 'Remove vote from' : 'Vote for'} ${item.track.title}, ${item.votes} votes`}>
                <Ionicons name="arrow-up" size={16} color={voted ? c.onPrimary : c.onBackground} />
                <Text style={[GX_TYPE.titleSmall, { color: voted ? c.onPrimary : c.onBackground }]}>{item.votes}</Text>
            </TouchableScale>
            {canRemove ? (
                <TouchableScale style={styles.remove} onPress={() => onRemove(item.id)} hitSlop={6} accessibilityRole="button" accessibilityLabel={`Remove ${item.track.title}`}>
                    <Ionicons name="close" size={20} color={c.onSurfaceVariant} />
                </TouchableScale>
            ) : null}
        </View>
    );
});

export default function JamRoomScreen() {
    const insets = useSafeAreaInsets();
    const { theme, colors } = useTheme();
    const c = theme === 'soundwave' ? GX_LIGHT : GX_DARK;
    useScreenStatusBar(theme === 'soundwave' ? 'dark-content' : 'light-content', colors.background);
    const {
        room, myName, isHost, isConnected, leaveRoom, addToQueue, addLikedToQueue, vote, removeFromQueue,
        sortedQueue, messages, sendChat, nowPlaying, behind, playNow, skipNext, syncToRoom,
    } = useJam();
    const { isPlaying, togglePlayPause } = usePlayerSummary();
    const { showDialog } = useAppDialog();
    const [adding, setAdding] = useState(false);
    const [chatting, setChatting] = useState(false);
    const [seen, setSeen] = useState(0);

    useEffect(() => { if (chatting) setSeen(messages.length); }, [chatting, messages.length]);
    const unread = Math.max(0, messages.length - seen);
    const queued = useMemo(() => new Set(sortedQueue.flatMap(item => trackIds(item.track))), [sortedQueue]);
    const openAdd = useCallback(() => setAdding(true), []);

    if (!room) return null;

    const share = () => {
        Share.share({ message: `Listen with me on Groovix. Jam code ${room.slug}\n${createJamInviteLink(room.slug)}` });
    };
    const leave = () => showDialog({
        title: 'Leave this Jam?',
        message: isHost ? 'The music stops for everyone when the host leaves.' : 'You can come back with the same code.',
        icon: 'exit-outline',
        actions: [
            { text: 'Stay', tone: 'neutral' },
            { text: 'Leave', tone: 'destructive', onPress: leaveRoom },
        ],
    });

    const playingIds = nowPlaying ? trackIds(nowPlaying.track) : [];
    const isPlayingItem = (item: JamTrack) => trackIds(item.track).some(id => playingIds.includes(id));
    const hasNext = sortedQueue.some(item => !isPlayingItem(item));
    const status = !isConnected ? 'Reconnecting…' : behind ? 'Catching up with the host…' : isHost ? 'You are the host' : 'In sync with the host';

    return (
        <View style={[styles.screen, { backgroundColor: c.background, paddingTop: insets.top }]}>
            <FlatList data={sortedQueue} keyExtractor={item => item.id} windowSize={5}
                showsVerticalScrollIndicator={false} contentContainerStyle={styles.content}
                ListHeaderComponent={<>
                <View style={styles.header}>
                    <View style={styles.headerCopy}>
                        <Text style={[GX_TYPE.displayLarge, { color: c.onBackground }]}>Jam</Text>
                        <View style={styles.status}>
                            <View style={[styles.dot, { backgroundColor: isConnected && !behind ? SUCCESS : '#FF9F0A' }]} />
                            <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]} numberOfLines={1}>{status}</Text>
                        </View>
                    </View>
                    <TouchableScale style={[glassStyles.circle, { backgroundColor: c.control, borderColor: c.barEdge }]} onPress={() => setChatting(true)} accessibilityRole="button" accessibilityLabel={unread ? `Chat, ${unread} new messages` : 'Chat'}>
                        <Ionicons name="chatbubble-ellipses" size={24} color={c.onBackground} />
                        {unread > 0 ? <View style={styles.unread}><Text style={[GX_TYPE.labelSmall, styles.unreadText]}>{unread > 9 ? '9+' : unread}</Text></View> : null}
                    </TouchableScale>
                </View>

                {/* What the room hears */}
                <View style={[styles.card, { backgroundColor: c.surfaceVariant }]}>
                    {nowPlaying ? (
                        <View style={styles.now}>
                            <Image source={{ uri: API.getCoverUrl(nowPlaying.track.album?.cover, 320) }} style={[styles.nowArt, { backgroundColor: c.control }]} />
                            <View style={styles.nowCopy}>
                                <Text style={[GX_TYPE.titleLarge, { color: c.onBackground }]} numberOfLines={2}>{nowPlaying.track.title}</Text>
                                <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]} numberOfLines={1}>{nowPlaying.track.artist?.name}</Text>
                                {isHost ? (
                                    <View style={styles.controls}>
                                        <TouchableScale style={[styles.control, { backgroundColor: ACCENT_FILL }]} onPress={togglePlayPause} accessibilityRole="button" accessibilityLabel={isPlaying ? 'Pause for everyone' : 'Play for everyone'}>
                                            <Ionicons name={isPlaying ? 'pause' : 'play'} size={22} color={ON_ACCENT} />
                                        </TouchableScale>
                                        {hasNext ? (
                                            <TouchableScale style={[styles.control, { backgroundColor: c.outline }]} onPress={skipNext} accessibilityRole="button" accessibilityLabel="Next song for everyone">
                                                <Ionicons name="play-forward" size={20} color={c.onBackground} />
                                            </TouchableScale>
                                        ) : null}
                                    </View>
                                ) : behind ? <Button label="Catch up" icon="sync" size="medium" onPress={syncToRoom} style={styles.sync} /> : null}
                            </View>
                        </View>
                    ) : (
                        <View style={styles.idle}>
                            <Text style={[GX_TYPE.titleLarge, { color: c.onBackground }]}>Nothing playing yet</Text>
                            <Text style={[GX_TYPE.bodyMedium, styles.idleText, isHost && sortedQueue.length > 0 && styles.idleAction, { color: c.onSurfaceVariant }]}>
                                {sortedQueue.length === 0 ? 'Add a song to get the Jam going.' : isHost ? 'Your queue is ready.' : 'The host starts the music.'}
                            </Text>
                            {isHost && sortedQueue.length > 0 ? <Button label="Start playing" icon="play" onPress={() => playNow(sortedQueue[0].id)} /> : null}
                        </View>
                    )}
                </View>

                {/* Who is here, and how to get others in */}
                <View style={[styles.card, styles.invite, { backgroundColor: c.surfaceVariant }]}>
                    <View style={styles.inviteCopy}>
                        <Text style={[GX_TYPE.bodyMedium, { color: c.onSurfaceVariant }]}>Jam code</Text>
                        <Text style={[GX_TYPE.headlineLarge, styles.code, { color: c.onBackground }]} selectable>{room.slug}</Text>
                    </View>
                    <Button label="Invite" icon="person-add" variant="secondary" size="medium" onPress={share} style={{ backgroundColor: c.outline }} accessibilityLabel="Share the invite link" />
                </View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.people}>
                    {room.participants.map((name, index) => (
                        <View key={name} style={styles.person}>
                            <View style={[styles.avatar, { backgroundColor: c.control }]}>
                                <Text style={[GX_TYPE.titleLarge, { color: c.onBackground }]}>{name.charAt(0).toUpperCase()}</Text>
                            </View>
                            <Text style={[GX_TYPE.labelMedium, styles.personName, { color: c.onBackground }]} numberOfLines={1}>{name === myName ? 'You' : name}</Text>
                            {index === 0 ? <Text style={[GX_TYPE.labelSmall, { color: c.onSurfaceVariant }]}>Host</Text> : null}
                        </View>
                    ))}
                </ScrollView>

                <View style={styles.sectionHeader}>
                    <Text style={[GX_TYPE.headlineMedium, { color: c.onBackground }]}>Queue</Text>
                    <Button label="Add songs" icon="add" variant={sortedQueue.length || nowPlaying ? 'secondary' : 'primary'} size="medium" onPress={openAdd} />
                </View>
                </>}
                renderItem={({ item }) => (
                    <QueueRow
                        key={item.id}
                        item={item}
                        playing={isPlayingItem(item)}
                        voted={item.voters.includes(myName)}
                        canRemove={isHost || item.addedBy === myName}
                        onPlay={isHost ? playNow : undefined}
                        onVote={vote}
                        onRemove={removeFromQueue}
                        c={c}
                    />
                )}
                ListEmptyComponent={<Text style={[GX_TYPE.bodyMedium, styles.emptyQueue, { color: c.onSurfaceVariant }]}>Anyone can add songs. The most voted plays next.</Text>}

                ListFooterComponent={<Button label="Leave Jam" variant="danger" onPress={leave} style={styles.leave} />}
            />

            <JamAddSongs visible={adding} onClose={() => setAdding(false)} queued={queued} onAdd={addToQueue} onPlayLiked={isHost ? addLikedToQueue : undefined} />
            <JamChat visible={chatting} onClose={() => setChatting(false)} messages={messages} myName={myName} onSend={sendChat} />
        </View>
    );
}

const styles = StyleSheet.create({
    screen: { flex: 1 },
    content: { paddingBottom: 190 },
    header: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: PAGE_GUTTER, paddingTop: 8, paddingBottom: 16 },
    headerCopy: { flex: 1, minWidth: 0 },
    status: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 },
    dot: { width: 8, height: 8, borderRadius: 4 },
    unread: { position: 'absolute', top: -2, right: -2, minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 5, alignItems: 'center', justifyContent: 'center', backgroundColor: ACCENT_RED },
    unreadText: { color: ON_ACCENT },
    card: { marginHorizontal: PAGE_GUTTER, borderRadius: 18, padding: 16, marginBottom: 12 },
    now: { flexDirection: 'row', gap: 16 },
    nowArt: { width: 116, height: 116, borderRadius: 12 },
    nowCopy: { flex: 1, minWidth: 0, justifyContent: 'center' },
    controls: { flexDirection: 'row', gap: 10, marginTop: 12 },
    control: { width: 44, height: 44, borderRadius: 22, alignItems: 'center', justifyContent: 'center' },
    sync: { alignSelf: 'flex-start', marginTop: 12 },
    idle: { paddingVertical: 4 },
    idleText: { marginTop: 4 },
    idleAction: { marginBottom: 14 },
    invite: { flexDirection: 'row', alignItems: 'center' },
    inviteCopy: { flex: 1, minWidth: 0 },
    code: { letterSpacing: 4 },
    people: { paddingHorizontal: PAGE_GUTTER, paddingTop: 8, gap: 16 },
    person: { width: 60, alignItems: 'center' },
    avatar: { width: 52, height: 52, borderRadius: 26, alignItems: 'center', justifyContent: 'center' },
    personName: { marginTop: 6 },
    sectionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: PAGE_GUTTER, paddingTop: 24, paddingBottom: 10 },
    queueRow: { flexDirection: 'row', alignItems: 'center', paddingLeft: PAGE_GUTTER, paddingRight: 12, paddingVertical: 6 },
    queueSong: { flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center' },
    queueArt: { width: 52, height: 52, borderRadius: 8 },
    queueCopy: { flex: 1, minWidth: 0, marginHorizontal: 14 },
    vote: { flexDirection: 'row', alignItems: 'center', gap: 4, height: 36, borderRadius: 18, paddingHorizontal: 12 },
    remove: { width: 36, height: 36, alignItems: 'center', justifyContent: 'center' },
    emptyQueue: { paddingHorizontal: PAGE_GUTTER },
    leave: { marginHorizontal: PAGE_GUTTER, marginTop: 28 },
});
