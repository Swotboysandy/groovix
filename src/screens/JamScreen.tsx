// Where a Jam starts: create one or join with a code.
import React, { useEffect, useRef, useState } from 'react';
import {
    View, Text, TextInput, StyleSheet, Animated, Easing, Image,
    ScrollView, KeyboardAvoidingView, Share, TouchableOpacity,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import { useJam } from '../context/JamContext';
import { APP_VERSION } from '../services/updater';
import Button from '../components/Button';
import { useAppDialog } from '../context/DialogContext';
import { useTheme } from '../context/ThemeContext';
import { useScreenStatusBar } from '../hooks/useScreenStatusBar';
import { createJamInviteLink } from '../services/jamLinks';
import { getUserProfile } from '../store/userProfile';
import DraggableBottomSheet from '../components/DraggableBottomSheet';
import { ACCENT_RED, GX_DARK, GX_LIGHT, GX_TYPE, PAGE_GUTTER, type GXColors } from '../theme/groovix';

/** Groovix room codes are five characters. */
const CODE_LENGTH = 5;

/** The listener's photo inside slow rings. The rings are drawn once and only scaled. */
function BroadcastAvatar({ uri, c, size = 104 }: { uri?: string; c: GXColors; size?: number }) {
    const breathe = useRef(new Animated.Value(0)).current;
    useEffect(() => {
        const loop = Animated.loop(Animated.sequence([
            Animated.timing(breathe, { toValue: 1, duration: 2600, easing: Easing.inOut(Easing.cubic), useNativeDriver: true }),
            Animated.timing(breathe, { toValue: 0, duration: 2600, easing: Easing.inOut(Easing.cubic), useNativeDriver: true }),
        ]));
        loop.start();
        return () => loop.stop();
    }, [breathe]);
    const full = size + 108;
    return (
        <View style={{ width: full, height: full, alignItems: 'center', justifyContent: 'center' }}>
            <Animated.View renderToHardwareTextureAndroid style={[StyleSheet.absoluteFill, styles.rings, { transform: [{ scale: breathe.interpolate({ inputRange: [0, 1], outputRange: [0.94, 1.02] }) }] }]}>
                {[0, 36, 72].map((inset, index) => (
                    <View key={inset} style={{ position: 'absolute', width: full - inset, height: full - inset, borderRadius: full, backgroundColor: ACCENT_RED, opacity: 0.07 + index * 0.05 }} />
                ))}
            </Animated.View>
            {uri ? (
                <Image source={{ uri }} style={{ width: size, height: size, borderRadius: size / 2 }} />
            ) : (
                <View style={[styles.avatar, { width: size, height: size, borderRadius: size / 2, backgroundColor: c.surfaceVariant }]}>
                    <Ionicons name="person" size={size * 0.45} color={c.onBackground} />
                </View>
            )}
        </View>
    );
}

// PartyCodeField: one cell per character over a hidden input.
function PartyCodeField({ code, onChange, onSubmit, c }: { code: string; onChange: (v: string) => void; onSubmit: () => void; c: GXColors }) {
    const [focused, setFocused] = useState(false);
    const input = useRef<TextInput>(null);
    return (
        <TouchableOpacity activeOpacity={1} onPress={() => input.current?.focus()} style={styles.codeRow}>
            {Array.from({ length: CODE_LENGTH }, (_, index) => {
                const active = focused && index === Math.min(code.length, CODE_LENGTH - 1);
                return (
                    <View key={index} style={[styles.codeCell, { backgroundColor: c.surfaceVariant, borderColor: active ? c.primary : c.outline }]}>
                        <Text style={[GX_TYPE.titleLarge, { color: c.onBackground }]}>{code[index] ?? ''}</Text>
                    </View>
                );
            })}
            <TextInput
                ref={input}
                value={code}
                onChangeText={text => onChange(text.replace(/[^a-z0-9]/gi, '').toUpperCase().slice(0, CODE_LENGTH))}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                autoCapitalize="characters"
                autoCorrect={false}
                returnKeyType="done"
                onSubmitEditing={() => code.length === CODE_LENGTH && onSubmit()}
                style={styles.hiddenInput}
                caretHidden
            />
        </TouchableOpacity>
    );
}

export default function JamScreen({ inviteCode }: { inviteCode?: string }) {
    const insets = useSafeAreaInsets();
    const { createRoom, joinRoom } = useJam();
    const { showDialog } = useAppDialog();
    const { theme, colors } = useTheme();
    useScreenStatusBar(theme === 'midnight' ? 'light-content' : 'dark-content', colors.background);
    const c = theme === 'soundwave' ? GX_LIGHT : GX_DARK;

    const [sheet, setSheet] = useState<null | 'create' | 'join'>(null);
    const [name, setName] = useState('');
    const [avatar, setAvatar] = useState<string | undefined>();
    const [code, setCode] = useState('');
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        getUserProfile().then(profile => {
            if (profile.displayName !== 'My Library') setName(current => current || profile.displayName);
            setAvatar(profile.avatarUri);
        });
    }, []);

    useEffect(() => {
        const invitedRoom = inviteCode?.trim().toUpperCase();
        if (!invitedRoom) return;
        setCode(invitedRoom);
        setSheet('join');
    }, [inviteCode]);

    const handleCreate = async () => {
        const trimmed = name.trim();
        if (!trimmed) { showDialog({ title: 'Enter your name', icon: 'person-outline' }); return; }
        setLoading(true);
        try {
            const roomCode = await createRoom(trimmed);
            // JamTab swaps to the room view automatically once `room` is set.
            const link = createJamInviteLink(roomCode);
            Share.share({ message: `Listen with me on Groovix. Jam code ${roomCode}\n${link}` });
        } catch {
            showDialog({ title: 'Could not start the Jam', message: 'Please try again.', icon: 'cloud-offline-outline' });
        } finally {
            setLoading(false);
        }
    };

    const handleJoin = async () => {
        const trimmed = name.trim();
        if (!trimmed) { showDialog({ title: 'Enter your name', icon: 'person-outline' }); return; }
        if (!code.trim()) { showDialog({ title: 'Enter a Jam code', icon: 'keypad-outline' }); return; }
        setLoading(true);
        try {
            const ok = await joinRoom(code.trim(), trimmed);
            if (!ok) { showDialog({ title: 'Jam not found', message: 'Check the code and try again.', icon: 'search-outline' }); return; }
        } catch {
            showDialog({ title: 'Could not join the Jam', message: 'Please try again.', icon: 'cloud-offline-outline' });
        } finally {
            setLoading(false);
        }
    };

    const nameField = (
        <View style={[styles.nameField, { backgroundColor: c.surfaceVariant }]}>
            <Ionicons name="person-circle-outline" size={22} color={c.onSurfaceVariant} />
            <TextInput
                style={[GX_TYPE.bodyLarge, styles.nameInput, { color: c.onBackground }]}
                placeholder="Your name in the Jam"
                placeholderTextColor={c.onSurfaceVariant}
                value={name}
                onChangeText={setName}
                maxLength={24}
            />
        </View>
    );

    return (
        <KeyboardAvoidingView style={{ flex: 1, backgroundColor: c.background }} behavior="padding">
            <ScrollView contentContainerStyle={[styles.container, { paddingTop: insets.top + 8 }]} keyboardShouldPersistTaps="handled">
                <Text style={[GX_TYPE.displayLarge, styles.pageTitle, { color: c.onBackground }]}>Jam</Text>

                <View style={styles.landing}>
                    <BroadcastAvatar uri={avatar} c={c} />
                    <Text style={[GX_TYPE.headlineMedium, styles.landingTitle, { color: c.onBackground }]}>Listen together</Text>
                    <Text style={[GX_TYPE.bodyLarge, styles.landingSubtitle, { color: c.onSurfaceVariant }]}>
                        Everyone hears the same song at the same time. Anyone can add songs and vote on what plays next.
                    </Text>
                    <Button label="Start a Jam" onPress={() => setSheet('create')} style={styles.pill} />
                    <Button label="Join with a code" variant="secondary" onPress={() => setSheet('join')} style={styles.pill} />
                </View>

                <Text style={[GX_TYPE.labelMedium, styles.version, { color: c.onSurfaceVariant }]}>Everyone needs Groovix v{APP_VERSION}</Text>
            </ScrollView>

            <DraggableBottomSheet visible={sheet === 'create'} onClose={() => setSheet(null)} sheetStyle={[styles.sheet, { backgroundColor: c.background }]} backdropLabel="Close start a Jam">
                <Text style={[GX_TYPE.titleLarge, styles.sheetTitle, { color: c.onBackground }]}>Start a Jam</Text>
                <Text style={[GX_TYPE.bodyMedium, styles.sheetSubtitle, { color: c.onSurfaceVariant }]}>Pick the name friends will see. You get a code to share.</Text>
                {nameField}
                <View style={styles.sheetGap} />
                <Button label="Start a Jam" onPress={handleCreate} loading={loading} disabled={!name.trim()} />
            </DraggableBottomSheet>

            <DraggableBottomSheet visible={sheet === 'join'} onClose={() => setSheet(null)} sheetStyle={[styles.sheet, { backgroundColor: c.background }]} backdropLabel="Close join a Jam">
                <Text style={[GX_TYPE.titleLarge, styles.sheetTitle, { color: c.onBackground }]}>Join a Jam</Text>
                <Text style={[GX_TYPE.bodyMedium, styles.sheetSubtitle, { color: c.onSurfaceVariant }]}>Enter the code your friend shared.</Text>
                <PartyCodeField code={code} onChange={setCode} onSubmit={handleJoin} c={c} />
                <View style={styles.sheetGap} />
                {nameField}
                <View style={styles.sheetGap} />
                <Button label="Join" onPress={handleJoin} loading={loading} disabled={code.length < CODE_LENGTH || !name.trim()} />
            </DraggableBottomSheet>
        </KeyboardAvoidingView>
    );
}

const styles = StyleSheet.create({
    container: { paddingBottom: 190 },
    pageTitle: { paddingHorizontal: PAGE_GUTTER, paddingTop: 8 },
    landing: { alignItems: 'center', paddingHorizontal: PAGE_GUTTER, paddingTop: 20 },
    rings: { alignItems: 'center', justifyContent: 'center' },
    avatar: { alignItems: 'center', justifyContent: 'center' },
    landingTitle: { fontFamily: 'SFProDisplay-Bold', fontSize: 30, lineHeight: 37, textAlign: 'center', marginTop: 20 },
    landingSubtitle: { textAlign: 'center', marginTop: 8, marginBottom: 24, paddingHorizontal: 16 },
    pill: { alignSelf: 'stretch', marginBottom: 10 },
    version: { textAlign: 'center', marginTop: 8 },
    sheet: { paddingHorizontal: 20, paddingBottom: 28 },
    sheetTitle: { marginTop: 4 },
    sheetSubtitle: { marginTop: 4, marginBottom: 18 },
    sheetGap: { height: 14 },
    nameField: { height: 52, borderRadius: 12, paddingHorizontal: 14, flexDirection: 'row', alignItems: 'center', gap: 10 },
    nameInput: { flex: 1, padding: 0 },
    codeRow: { flexDirection: 'row', gap: 8 },
    codeCell: { flex: 1, height: 52, borderRadius: 12, borderWidth: 1.5, alignItems: 'center', justifyContent: 'center' },
    hiddenInput: { position: 'absolute', opacity: 0, width: '100%', height: '100%' },
});
