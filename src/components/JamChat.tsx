// The Jam's chat sheet.
import React, { useEffect, useRef, useState } from 'react';
import { FlatList, KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Ionicons from 'react-native-vector-icons/Ionicons';
import type { ChatMessage } from '../context/JamContext';
import { useTheme } from '../context/ThemeContext';
import { ACCENT_FILL, GX_DARK, GX_LIGHT, GX_TYPE, ON_ACCENT, PAGE_GUTTER } from '../theme/groovix';
import Button from './Button';
import DraggableBottomSheet from './DraggableBottomSheet';
import TouchableScale from './TouchableScale';

export default function JamChat({ visible, onClose, messages, myName, onSend }: {
    visible: boolean; onClose: () => void; messages: ChatMessage[]; myName: string; onSend: (text: string) => void;
}) {
    const insets = useSafeAreaInsets();
    const { theme } = useTheme();
    const c = theme === 'soundwave' ? GX_LIGHT : GX_DARK;
    const [text, setText] = useState('');
    const list = useRef<FlatList>(null);
    const ready = Boolean(text.trim());

    useEffect(() => {
        if (!visible || !messages.length) return;
        const timer = setTimeout(() => list.current?.scrollToEnd({ animated: true }), 80);
        return () => clearTimeout(timer);
    }, [messages, visible]);

    const send = () => {
        if (!ready) return;
        onSend(text.trim());
        setText('');
    };

    return (
        <DraggableBottomSheet visible={visible} onClose={onClose} sheetStyle={[styles.sheet, { backgroundColor: c.surface }]} backdropLabel="Close chat">
            <KeyboardAvoidingView style={styles.fill} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
                <View style={styles.header}>
                    <Text style={[GX_TYPE.headlineMedium, { color: c.onBackground }]}>Chat</Text>
                    <Button label="Done" variant="secondary" size="medium" onPress={onClose} style={styles.done} />
                </View>
                <FlatList
                    ref={list}
                    data={messages}
                    keyExtractor={message => message.id}
                    contentContainerStyle={styles.messages}
                    showsVerticalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    ListEmptyComponent={<Text style={[GX_TYPE.bodyMedium, styles.empty, { color: c.onSurfaceVariant }]}>No messages yet. Say hi to everyone.</Text>}
                    renderItem={({ item, index }) => {
                        const mine = item.sender === myName;
                        const first = messages[index - 1]?.sender !== item.sender;
                        return (
                            <View style={[styles.message, mine && styles.mine, first && styles.first]}>
                                {!mine && first ? <Text style={[GX_TYPE.labelMedium, styles.sender, { color: c.onSurfaceVariant }]}>{item.sender}</Text> : null}
                                <View style={[styles.bubble, { backgroundColor: mine ? ACCENT_FILL : c.control }]}>
                                    <Text style={[GX_TYPE.bodyLarge, { color: mine ? ON_ACCENT : c.onBackground }]}>{item.text}</Text>
                                </View>
                            </View>
                        );
                    }}
                />
                <View style={[styles.composer, { paddingBottom: insets.bottom + 12 }]}>
                    <TextInput
                        style={[GX_TYPE.bodyLarge, styles.input, { color: c.onBackground, backgroundColor: c.surfaceVariant }]}
                        placeholder="Message"
                        placeholderTextColor={c.onSurfaceVariant}
                        selectionColor={c.primary}
                        value={text}
                        onChangeText={setText}
                        onSubmitEditing={send}
                        returnKeyType="send"
                        maxLength={500}
                        accessibilityLabel="Message"
                    />
                    <TouchableScale style={[styles.send, { backgroundColor: ready ? ACCENT_FILL : c.control }]} onPress={send} disabled={!ready} accessibilityRole="button" accessibilityLabel="Send" accessibilityState={{ disabled: !ready }}>
                        <Ionicons name="arrow-up" size={22} color={ready ? ON_ACCENT : c.onSurfaceVariant} />
                    </TouchableScale>
                </View>
            </KeyboardAvoidingView>
        </DraggableBottomSheet>
    );
}

const styles = StyleSheet.create({
    sheet: { height: '92%' },
    fill: { flex: 1 },
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: PAGE_GUTTER, paddingBottom: 12 },
    done: { height: 36, paddingHorizontal: 16 },
    messages: { flexGrow: 1, paddingHorizontal: PAGE_GUTTER, paddingBottom: 8 },
    empty: { textAlign: 'center', paddingTop: 48 },
    message: { alignSelf: 'flex-start', maxWidth: '80%', marginTop: 3 },
    mine: { alignSelf: 'flex-end' },
    first: { marginTop: 12 },
    sender: { marginLeft: 14, marginBottom: 4 },
    bubble: { borderRadius: 20, paddingHorizontal: 14, paddingVertical: 9 },
    composer: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: PAGE_GUTTER, paddingTop: 10 },
    input: { flex: 1, height: 46, borderRadius: 23, paddingHorizontal: 16, paddingVertical: 0 },
    send: { width: 46, height: 46, borderRadius: 23, alignItems: 'center', justifyContent: 'center' },
});
